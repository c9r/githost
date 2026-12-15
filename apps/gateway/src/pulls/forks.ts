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
import { repoStub, tenantStub } from "../env";
import { tenantOfRepo } from "../events/tenant-reads";
import type { Kind } from "../directory/directory";
import { actorId, type RepoEvent } from "../events/emit";
import { parseRepo, storageKey } from "../accounts/names";

/** Handles (`name` for acceptance repositories, else `owner/name`) name Repo DOs by full name. */
const stubOf = (env: Env, handle: string) =>
  repoStub(env, parseRepo(handle)?.full ?? handle);

/** A fork push, as the push event (MODEL.md §5) carries it to collab's consumer. */
export interface ForkPush {
  /** The fork's handle; `pulls[].base` are handles too. */
  fork: string;
  ref: string;
  head: string;
  agent: string;
  agentKind: Kind;
  /** The pusher's account id (absent: not known). */
  agentId?: number | undefined;
  pulls: { base: string; base_key: string; number: number }[];
}

/**
 * Pull requests one invocation re-syncs: at most 12 subrequests (syncForkPulls). Past these, the
 * rest go on as a `collab.fork_sync` envelope (1 more), FORK_PULLS_FOLLOWED at a time, as do all
 * of them when the push also moved the default branch (pulls/consumer.ts FORK_SYNC).
 */
export const FORK_PULLS_FOLLOWED = 3;

/**
 * Pull requests one fork branch keeps in step: the push event lists at most these (repo.ts
 * outgoingPulls), about 80 bytes each, so 8 KB of an envelope. A branch open against more than
 * 100 bases at once is past anything a tenant does in practice; the 101st and later are synced
 * by the next push that names them, never silently by this one.
 */
export const FORK_PULLS_LISTED = 100;

/**
 * Links one `repository deleted` event names, per side (outgoing pull requests of a deleted fork,
 * forks into a deleted base): one subrequest each, so at most 2 × 5 = 10 per invocation. The
 * list only makes it prompt: past it (`truncated`), a deleted fork's pull request finds its fork
 * gone when read (GET …/pulls/:n), and a fork's rows for a deleted base go the first time a push
 * re-syncs them (syncForkPulls). Repositories are compared by storage key (r<id>), never by
 * name: a name can be made again at once.
 */
export const FORK_LINKS_ON_DELETE = 5;

/** The `fork_links` of a `repository deleted` payload (repo.ts forkLinks). */
export interface ForkLinks {
  outgoing_pulls: { base: string; base_key: string; number: number }[];
  incoming_forks: { repo: string; key: string }[];
  truncated: boolean;
}

/** A repository was deleted: end its fork links on the other side (see FORK_LINKS_ON_DELETE). */
export async function forkDeleted(env: Env, e: RepoEvent): Promise<void> {
  const l = (e.payload as { fork_links?: ForkLinks | undefined }).fork_links;
  if (l === undefined) return;
  // Forking came after stored ids, so a repository with fork links has one.
  if (e.repo.id === undefined) return;
  const gone = storageKey(e.repo.id);
  const a = {
    name: e.actor.login,
    kind: e.actor.kind as Kind,
    ...(actorId(e.actor) !== null ? { id: actorId(e.actor)! } : {}),
  };
  for (const o of l.outgoing_pulls.slice(0, FORK_LINKS_ON_DELETE)) {
    const r = await stubOf(env, o.base).collab(
      { ...a, repo: o.base },
      { op: "forkGone", n: o.number, headKey: gone },
    );
    if ("error" in r)
      console.error(`fork deleted: ${o.base}#${o.number}: ${r.error}`);
  }
  for (const f of l.incoming_forks.slice(0, FORK_LINKS_ON_DELETE))
    await stubOf(env, f.repo).unlinkBase(gone);
}

/** The push event (RepoEvent) as a ForkPush, or undefined if it names no outgoing pull requests. */
export function forkPushOf(e: RepoEvent): ForkPush | undefined {
  if (e.type !== "push") return undefined;
  // repo.ts emitRefUpdate: `outgoing_pulls` only when the branch has some.
  const p = e.payload as {
    ref: string;
    after: string;
    outgoing_pulls?:
      | { base: string; base_key: string; number: number }[]
      | undefined;
  };
  if (p.outgoing_pulls === undefined) return undefined;
  const fork = parseRepo(e.repo.full_name)?.handle ?? e.repo.full_name;
  return {
    fork,
    ref: p.ref,
    head: p.after,
    agent: e.actor.login,
    agentKind: e.actor.kind as Kind,
    ...(actorId(e.actor) !== null ? { agentId: actorId(e.actor)! } : {}),
    pulls: p.outgoing_pulls,
  };
}

/**
 * Re-sync the first FORK_PULLS_FOLLOWED pull requests a fork push moved, and return the rest
 * for the caller to send on (none when the branch has moved again). The fork's state (1, once), then each: the base's
 * view of the pull request and its packs (1); whether their authors can still read the fork (the
 * fork's tenant from the directory, 1, and its readersOf, 1, for all); then each: adopt (1), the new
 * revision (1). At most 1 + 3 + 2 + 3 × 2 = 12.
 *
 * Only while the pull request's author can read the fork: someone who opened one from a
 * repository they could read then, and can't now, gets none of its later commits (hardening.md M1).
 */
export async function syncForkPulls(
  env: Env,
  m: ForkPush,
): Promise<ForkPush["pulls"]> {
  const fork = stubOf(env, m.fork);
  const fs = await fork.state();
  if (fs.refs.find((r) => r.name === m.ref)?.oid !== m.head) return []; // moved again: a later push carries it
  const rest = m.pulls.slice(FORK_PULLS_FOLLOWED);
  const due: {
    p: ForkPush["pulls"][number];
    base: ReturnType<typeof stubOf>;
    info: NonNullable<
      Awaited<ReturnType<ReturnType<typeof stubOf>["forkPullInfo"]>>
    >;
  }[] = [];
  for (const p of m.pulls.slice(0, FORK_PULLS_FOLLOWED)) {
    const base = stubOf(env, p.base);
    const info = await base.forkPullInfo(p.number);
    // The base was deleted (or made again under its name): drop the fork's rows for it (1 more).
    if (info === null || info.key !== p.base_key) {
      await fork.unlinkBase(p.base_key);
      continue;
    }
    if (
      !info.open ||
      info.headRepo?.toLowerCase() !== m.fork.toLowerCase() ||
      info.head === m.head
    )
      continue;
    due.push({ p, base, info });
  }
  if (due.length === 0) return rest;
  const repo = m.fork; // tenants key repositories by handle too, as forkPushOf names the fork
  const t = await tenantOfRepo(env, repo);
  const readers =
    t === undefined
      ? {}
      : await tenantStub(env, t).readersOf([
          { repo, logins: due.map((d) => d.info.author) },
        ]);
  const reads = new Set((readers[repo] ?? []).map((l) => l.toLowerCase()));
  // In order (outgoing_pulls by base, then number), one at a time, after the one readers check.
  // tests/api/collab.ts "…its author can no longer read…" relies on it: once a later base's pull
  // has the push, an earlier one's was decided. Split, reorder or queue this per pull, and that
  // test needs another witness.
  for (const { p, base, info } of due) {
    if (!reads.has(info.author.toLowerCase())) continue;
    const a = await adopt(env, {
      target: info.key,
      targetPacks: info.packs,
      source: fs.key ?? "",
      sourcePacks: fs.packs,
      head: m.head,
      have: info.have,
      agent: m.agent,
    });
    const r = await base.syncForkPull(
      {
        repo: p.base,
        name: m.agent,
        kind: m.agentKind,
        ...(m.agentId !== undefined ? { id: m.agentId } : {}),
      },
      p.number,
      m.fork,
      m.head,
      a.pack,
    );
    if ("error" in r)
      console.error(`fork pull ${p.base}#${p.number}: ${r.error}`);
  }
  return rest;
}
