// The `collab` queue's consumer (events router, src/events/queue.ts collabWants). One envelope per
// invocation (max_batch_size 1), each a fixed number of subrequests:
// - a push that moves the default branch: its new commits' messages close ("Fixes #n") and
//   reference issues (state 1, engine log 1, Repo DO 1);
// - `collab.cross_reference_out` from a public repository: the issues it named in other
//   repositories get a cross-referenced event (1 each, at most MAX_FOREIGN_REFS);
// - a push naming the fork branch's pull requests (`outgoing_pulls`): each is re-synced
//   (pulls/forks.ts: the fork's state 1, then 3 each, at most FORK_PULLS_FOLLOWED).
// A push can be both (a fork's default branch): 3 + 1 + 3 × 3 = 13.
import { parseRepo } from "../accounts/names";
import { engineFetch } from "../budget";
import type { Env } from "../env";
import { repoStub } from "../env";
import type { QueueBody, RepoEvent } from "../events/emit";
import { MAX_FOREIGN_REFS } from "../issues/store";
import type { Kind } from "../registry";
import { forkPushOf, syncForkPulls } from "./forks";

/** Commits read per default-branch push (the newest first); more are left unreferenced. */
export const MAX_PUSH_COMMITS = 100;

type PushPayload = { ref?: string; before?: string; after?: string; created?: boolean; deleted?: boolean; default_branch?: string | null };
type Source = { type: string; number: number; title: string; pull: boolean; repo: string };

const actorOf = (e: RepoEvent, repo: string) => ({ repo, name: e.actor.login, kind: e.actor.kind as Kind });

export async function collabConsumer(batch: MessageBatch<QueueBody>, env: Env): Promise<void> {
  for (const msg of batch.messages) {
    try {
      await handle(env, msg.body);
      msg.ack();
    } catch (e) {
      console.error(`collab queue: ${(e as Error).message}`);
      msg.retry();
    }
  }
}

async function handle(env: Env, b: QueueBody): Promise<void> {
  if (b.type === "githost.state") return;
  const e = b as RepoEvent;
  if (e.type === "push") {
    const p = e.payload as PushPayload;
    if (!p.created && !p.deleted && p.default_branch && p.ref === `refs/heads/${p.default_branch}`) await commitRefs(env, e, p);
    const fork = forkPushOf(e);
    if (fork) await syncForkPulls(env, fork);
  } else if (e.type === "collab.cross_reference_out" && e.repo.visibility === "public") {
    await foreignRefs(env, e);
  }
}

/** The default branch moved from `before` to `after`: read the new commits' messages. */
async function commitRefs(env: Env, e: RepoEvent, p: PushPayload): Promise<void> {
  const rn = parseRepo(e.repo.full_name);
  if (!rn || !p.before || !p.after) return;
  const stub = repoStub(env, rn.full);
  const s = await stub.state();
  if (!s.key) return;
  const res = await engineFetch(env, `${env.ENGINE_URL}/repos/${s.key}/log`, {
    method: "POST",
    headers: { "x-githost-secret": env.INTERNAL_SECRET ?? "", "content-type": "application/json" },
    body: JSON.stringify({ packs: s.packs, start: [p.after], hide: [p.before], limit: MAX_PUSH_COMMITS }),
  });
  if (!res.ok) throw new Error(`engine log: ${res.status}`);
  const log = (await res.json()) as { oid: string; message: string }[];
  // Oldest first, so a later "Fixes" sees the issue as its earlier commits left it.
  const commits = log.filter((c) => c.message.includes("#")).reverse().map((c) => ({ oid: c.oid, message: c.message.slice(0, 4000) }));
  if (!commits.length) return;
  const r = await stub.collab(actorOf(e, rn.handle), { op: "commitRefs", commits });
  if ("error" in r) console.error(`commit references in ${rn.full}: ${r.error}`);
}

/** A public repository's issue named issues elsewhere: record it on each. */
async function foreignRefs(env: Env, e: RepoEvent): Promise<void> {
  const p = e.payload as { source?: Source; refs?: { repo: string | null; number: number }[] };
  if (!p.source) return;
  for (const ref of (p.refs ?? []).slice(0, MAX_FOREIGN_REFS)) {
    const rn = ref.repo ? parseRepo(ref.repo) : null;
    if (!rn) continue;
    const r = await repoStub(env, rn.full).collab(actorOf(e, rn.handle), { op: "crossReferencedFrom", n: ref.number, source: p.source });
    if ("error" in r) console.error(`cross-reference to ${rn.full}#${ref.number}: ${r.error}`);
  }
}
