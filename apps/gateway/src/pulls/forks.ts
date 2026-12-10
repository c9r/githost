// Pull requests from forks. The base never borrows the fork's packs: opening one adopts what the
// fork's branch has that the base lacks into the base (forks/adopt.ts, one engine call), so
// `refs/pull/<n>/head`, merging and the engine's diff all work on the base alone. The fork keeps
// `outgoing_pulls` (branch → base#n); a push to that branch names them in its `push` event, the
// events router hands that event to the `collab` queue, and its consumer (pulls/consumer.ts)
// adopts the new objects here and gives each pull request a new revision
// (pull_request.synchronize, approvals dismissed). Deleting either side ends the link: the
// `repository deleted` event names the other side (forkLinks in repo.ts) and the consumer marks
// the base's pull requests "unknown repository" or drops the fork's outgoing_pulls rows
// (forkDeleted below). Every step is a fixed number of subrequests.
import { adopt } from "../forks/adopt";
import type { Env } from "../env";
import { repoStub } from "../env";
import type { Kind } from "../registry";
import type { RepoEvent } from "../events/emit";
import { parseRepo } from "../accounts/names";

/** Handles (`name` for acceptance repositories, else `owner/name`) name Repo DOs by full name. */
const stubOf = (env: Env, handle: string) => repoStub(env, parseRepo(handle)?.full ?? handle);

/** A fork push, as the push event (MODEL.md §5) carries it to collab's consumer. */
export interface ForkPush {
  /** The fork's handle; `pulls[].base` are handles too. */
  fork: string;
  ref: string;
  head: string;
  agent: string;
  agentKind: Kind;
  pulls: { base: string; number: number }[];
}

/**
 * Pull requests one fork branch keeps in step (the push event lists at most these). Re-syncing
 * costs the fork's state (1) once, then 3 per pull request (base, engine, base): 3 keep one
 * consumer invocation at 13 subrequests even when the push also moved the default branch.
 */
export const FORK_PULLS_FOLLOWED = 3;

/**
 * Links one `repository deleted` event names, per side (outgoing pull requests of a deleted fork,
 * forks into a deleted base): one subrequest each, so at most 2 × 5 = 10 per invocation. More
 * than that are left: a deleted fork's further pull requests keep showing its name, and a
 * deleted base's further forks keep rows a push then finds stale (syncForkPulls skips them).
 */
export const FORK_LINKS_ON_DELETE = 5;

/** A repository was deleted: end its fork links on the other side (see FORK_LINKS_ON_DELETE). */
export async function forkDeleted(env: Env, e: RepoEvent): Promise<void> {
  const p = e.payload as { outgoing_pulls?: { base: string; number: number }[]; incoming_forks?: string[] };
  const gone = parseRepo(e.repo.full_name)?.handle ?? e.repo.full_name;
  const a = { name: e.actor.login, kind: e.actor.kind as Kind };
  for (const o of (p.outgoing_pulls ?? []).slice(0, FORK_LINKS_ON_DELETE)) {
    const r = await stubOf(env, o.base).collab({ ...a, repo: o.base }, { op: "forkGone", n: o.number, headRepo: gone });
    if ("error" in r) console.error(`fork deleted: ${o.base}#${o.number}: ${r.error}`);
  }
  for (const f of (p.incoming_forks ?? []).slice(0, FORK_LINKS_ON_DELETE)) await stubOf(env, f).unlinkBase(gone);
}

/** The push event (RepoEvent) as a ForkPush, or null if it names no outgoing pull requests. */
export function forkPushOf(e: RepoEvent): ForkPush | null {
  const p = e.payload as { ref?: string; after?: string; outgoing_pulls?: { base: string; number: number }[] };
  if (e.type !== "push" || !p.ref || !p.after || !p.outgoing_pulls?.length) return null;
  const fork = parseRepo(e.repo.full_name)?.handle ?? e.repo.full_name;
  return { fork, ref: p.ref, head: p.after, agent: e.actor.login, agentKind: e.actor.kind as Kind, pulls: p.outgoing_pulls };
}

/**
 * Re-sync the pull requests a fork push moved: the fork's state (1, once), then each: the base's
 * view of the pull request and its packs (1), adopt (1), the new revision (1).
 */
export async function syncForkPulls(env: Env, m: ForkPush): Promise<void> {
  const fork = stubOf(env, m.fork);
  const fs = await fork.state();
  if (fs.refs.find((r) => r.name === m.ref)?.oid !== m.head) return; // moved again: a later push carries it
  for (const p of m.pulls.slice(0, FORK_PULLS_FOLLOWED)) {
    const base = stubOf(env, p.base);
    const info = await base.forkPullInfo(p.number);
    if (!info || !info.open || info.headRepo?.toLowerCase() !== m.fork.toLowerCase() || info.head === m.head) continue;
    const a = await adopt(env, {
      target: info.key,
      targetPacks: info.packs,
      source: fs.key ?? "",
      sourcePacks: fs.packs,
      head: m.head,
      have: info.have,
      agent: m.agent,
    });
    const r = await base.syncForkPull({ repo: p.base, name: m.agent, kind: m.agentKind }, p.number, m.fork, m.head, a.pack);
    if ("error" in r) console.error(`fork pull ${p.base}#${p.number}: ${r.error}`);
  }
}
