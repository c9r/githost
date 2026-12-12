// Queue consumers (MODEL.md §5). Every handler runs under the same 16-subrequest counter as
// fetch (src/budget.ts), and each one's cost is fixed by construction: a bounded batch, a
// fixed number of sendBatch calls, and a capped number of DO calls.
//
//   events ──router──▶ index  ──▶ Index DO (one ingest call per batch)
//                 ├──▶ ci     (ci stream's consumer)
//                 ├──▶ collab (pushes with outgoing fork PRs: src/pulls/consumer.ts)
//                 ├──▶ notify ──▶ notify-deliver ──▶ inbox, one DO call per message
//                 └──▶ hooks  ──▶ hook-deliveries ──▶ one fetch per message

import type { Env } from "../env";
import { indexStub, repoStub } from "../env";
import { legacyRole } from "./index-do";
import { INDEX_DELAY_S } from "../search/seam";
import { handleOf, isOrgEvent, isRepoEvent, byteSize, MAX_BATCH_BYTES, MAX_BATCH_MESSAGES, type QueueBody, type RepoEvent, type StateMessage } from "./emit";
import type { RepoFactsChange } from "../registry";
import { registryWrite } from "../registry-client";

/** Queue names (wrangler.jsonc). */
export const Q = {
  events: "githost-events",
  index: "githost-index",
  ci: "githost-ci",
  collab: "githost-collab",
  notify: "githost-notify",
  notifyDeliver: "githost-notify-deliver",
  hooks: "githost-hooks",
  hookDeliveries: "githost-hook-deliveries",
  search: "githost-search",
} as const;

/** A queue producer binding (search's lives in its SearchEnv). */
type Route = { binding: string; wants: (b: QueueBody) => boolean; delaySeconds?: number };


type PushPayload = { ref?: string; created?: boolean; deleted?: boolean; default_branch?: string | null; outgoing_pulls?: unknown[] };

export function collabWants(b: QueueBody): boolean {
  if (!isRepoEvent(b)) return false;
  if (b.type === "push") {
    const p = b.payload as PushPayload;
    if ((p.outgoing_pulls?.length ?? 0) > 0) return true;
    return !p.created && !p.deleted && !!p.default_branch && p.ref === `refs/heads/${p.default_branch}`;
  }
  // A pull request's head (or its being reopened) is new: its code owners (pulls/owners.ts).
  if (b.type === "pull_request") return b.action === "opened" || b.action === "synchronize" || b.action === "reopened";
  if (b.type === "repository" && b.action === "deleted") {
    const l = (b.payload as { fork_links?: { outgoing_pulls?: unknown[]; incoming_forks?: unknown[] } }).fork_links;
    return (l?.outgoing_pulls?.length ?? 0) + (l?.incoming_forks?.length ?? 0) > 0;
  }
  if (b.type === "collab.auto_merge") return true;
  // The merge queue's steps (pulls/queue.ts): one entry each.
  if (b.type === "collab.queue") return true;
  return b.type === "collab.cross_reference_out" && b.repo.visibility === "public";
}

/** Downstream queues and what each one gets (the envelope, unchanged). */
export const ROUTES: Route[] = [
  { binding: "INDEX_QUEUE", wants: () => true },
  { binding: "CI_QUEUE", wants: (b) => b.type === "push" || b.type === "pull_request" || b.type === "merge_group" },
  // Collab (pulls/consumer.ts), from the envelope's data alone: pushes whose Repo DO named the
  // branch's outgoing fork pull requests; pushes that move the default branch (their commit
  // messages close and reference issues); a public repository's references to other ones.
  { binding: "COLLAB_QUEUE", wants: collabWants },
  { binding: "NOTIFY_QUEUE", wants: (b) => isRepoEvent(b) && !!b.notify?.participants.length },
  // Webhooks get GitHub's types; our legacy `review.*` types (the feed's) stay internal.
  { binding: "HOOKS_QUEUE", wants: (b) => isRepoEvent(b) && !b.type.includes(".") },
  // Search indexes the default branch's code and commits: pushes that move it (merges included)
  // and a created repository; a deleted one drops its repository-search row (the Search DO's
  // until S2, projects/platform/notebooks/search.md). Issue and pull request text needs no queue
  // (the Repo DO's triggers index it as it's written), and the rest of a deleted repository's
  // index goes with its Repo DO. Delayed
  // INDEX_DELAY_S (search/seam.ts), so a burst coalesces into one run per repository.
  {
    binding: "SEARCH_INDEX",
    delaySeconds: INDEX_DELAY_S,
    wants: (b) => {
      if (!isRepoEvent(b)) return false;
      if (b.type === "repository") return (b as RepoEvent).action === "created" || (b as RepoEvent).action === "deleted";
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
    // Org events (membership, teams, base role) are the index's alone.
    const bodies = msgs.map((m) => m.body).filter((b) => (r.binding === "INDEX_QUEUE" || !isOrgEvent(b)) && r.wants(b));
    if (bodies.length) await q.sendBatch(bodies.map((body) => ({ body, contentType: "json" as const })), r.delaySeconds ? { delaySeconds: r.delaySeconds } : undefined);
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
    if (isRepoEvent(b) && (b.payload as { truncated?: boolean }).truncated) {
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
  // The Registry's copy of direct grants (the agents directory reads it) and repository search's
  // facts (state messages that carry them, the newest per repository): one call, if any.
  const grants = ready.flatMap(grantChanges);
  const facts = factChanges(ready);
  if (grants.length || facts.length) await registryWrite(env, (r) => r.indexGrants(grants, facts));
}

/** Repository search's facts from a batch's state messages: the newest `v` per repository id (S2). */
export function factChanges(bodies: readonly QueueBody[]): RepoFactsChange[] {
  const by = new Map<number, RepoFactsChange>();
  for (const b of bodies) {
    if (b.type !== "githost.state") continue;
    const m = b as StateMessage;
    if (!m.registry || !m.repo.id) continue;
    const old = by.get(m.repo.id);
    if (!old || old.v < m.v) by.set(m.repo.id, { id: m.repo.id, v: m.v, ...m.registry });
  }
  return [...by.values()];
}

/** Direct grants a `repository` created or `member` event sets, by repository handle and old role names. */
function grantChanges(b: QueueBody): { repo: string; login: string; role: string | null; seq: number }[] {
  if (!isRepoEvent(b)) return [];
  const repo = handleOf(b.repo.full_name);
  const p = b.payload as { collaborators?: { login: string; role: string }[]; member?: { login?: string }; role?: string | null };
  if (b.type === "repository" && b.action === "created")
    return (p.collaborators ?? []).map((c) => ({ repo, login: c.login, role: legacyRole(c.role), seq: b.seq }));
  if (b.type === "member" && p.member?.login)
    return [{ repo, login: p.member.login, role: b.action === "removed" ? null : legacyRole(p.role ?? null), seq: b.seq }];
  return [];
}
