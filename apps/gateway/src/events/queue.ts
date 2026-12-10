// Queue consumers (MODEL.md §5). Every handler runs under the same 16-subrequest counter as
// fetch (src/budget.ts), and each one's cost is fixed by construction: a bounded batch, a
// fixed number of sendBatch calls, and a capped number of DO calls.
//
//   events ──router──▶ index  ──▶ Index DO (one ingest call per batch)
//                 ├──▶ ci     (ci stream's consumer)
//                 ├──▶ notify ──▶ notify-deliver ──▶ inbox, one DO call per message
//                 └──▶ hooks  ──▶ hook-deliveries ──▶ one fetch per message

import type { Env } from "../env";
import { indexStub, repoStub } from "../env";
import { byteSize, MAX_BATCH_BYTES, MAX_BATCH_MESSAGES, type QueueBody, type RepoEvent } from "./emit";

/** Queue names (wrangler.jsonc). */
export const Q = {
  events: "githost-events",
  index: "githost-index",
  ci: "githost-ci",
  notify: "githost-notify",
  notifyDeliver: "githost-notify-deliver",
  hooks: "githost-hooks",
  hookDeliveries: "githost-hook-deliveries",
  search: "githost-search",
} as const;

/** A queue producer binding (search's lives in its SearchEnv). */
type Route = { binding: string; wants: (b: QueueBody) => boolean };

const isEvent = (b: QueueBody): b is RepoEvent => b.type !== "githost.state";

/** Downstream queues and what each one gets (the envelope, unchanged). */
export const ROUTES: Route[] = [
  { binding: "INDEX_QUEUE", wants: () => true },
  { binding: "CI_QUEUE", wants: (b) => b.type === "push" || b.type === "pull_request" },
  { binding: "NOTIFY_QUEUE", wants: (b) => isEvent(b) && !!b.notify?.participants.length },
  { binding: "HOOKS_QUEUE", wants: (b) => isEvent(b) },
  // Search indexes the default branch: pushes that move it (merges included).
  {
    binding: "SEARCH_INDEX",
    wants: (b) => {
      if (b.type !== "push") return false;
      const p = (b as RepoEvent).payload as { ref?: string; deleted?: boolean; default_branch?: string | null };
      return !p.deleted && !!p.default_branch && p.ref === `refs/heads/${p.default_branch}`;
    },
  },
];

/**
 * Take the longest prefix of a batch that fits one sendBatch (100 messages, 256 KB); retry
 * the rest. Producers already keep their batches under that, so the rest is rare.
 */
export function fitting<T>(messages: readonly Message<T>[], limit = MAX_BATCH_MESSAGES, bytes = MAX_BATCH_BYTES): Message<T>[] {
  const out: Message<T>[] = [];
  let total = 0;
  for (const m of messages) {
    const n = byteSize(m.body);
    if (out.length >= limit || (out.length && total + n > bytes)) {
      m.retry({ delaySeconds: 1 });
      continue;
    }
    out.push(m);
    total += n;
  }
  return out;
}

/** `events`: one sendBatch per downstream queue, whatever the batch holds. */
export async function router(batch: MessageBatch<QueueBody>, env: Env): Promise<void> {
  const msgs = fitting(batch.messages);
  for (const r of ROUTES) {
    const q = (env as unknown as Record<string, Queue | undefined>)[r.binding];
    if (!q) continue;
    const bodies = msgs.map((m) => m.body).filter(r.wants);
    if (bodies.length) await q.sendBatch(bodies.map((body) => ({ body, contentType: "json" as const })));
  }
}

/** How many truncated payloads one invocation fetches back from Repo DOs. */
const REFETCH = 8;

/** `index`: payloads the queue left out come back from their Repo DO; then one Index DO call. */
export async function indexConsumer(batch: MessageBatch<QueueBody>, env: Env): Promise<void> {
  const ready: QueueBody[] = [];
  let refetched = 0;
  for (const m of batch.messages) {
    const b = m.body;
    if (isEvent(b) && (b.payload as { truncated?: boolean }).truncated) {
      if (refetched >= REFETCH) {
        m.retry({ delaySeconds: 1 });
        continue;
      }
      refetched++;
      const full = (await repoStub(env, b.repo.full_name).event(b.seq)) as unknown as RepoEvent | null;
      if (full) {
        ready.push({ ...b, payload: full.payload });
        continue;
      }
    }
    ready.push(b);
  }
  if (ready.length) await indexStub(env).ingest(ready);
}
