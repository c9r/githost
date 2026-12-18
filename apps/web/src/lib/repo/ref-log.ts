// A repository's newest ref updates (repo's GET /log?before=&limit=, newest first) as the pages
// draw them (lib/api.ts LogEntry, the gateway's GET .../log): RepoSide's "Recent activity" and the
// "Compare & pull request" prompt (lib/propose.ts recentPushes), and the ref log page a page at a
// time (readLogPage). Repo names who made each update by account id, so a page names them in its
// one directory batch (logIds, then people()).
//
// Bounds, in subrequests: readLog 1, readLogPage 1.

import * as RefsClient from "@githost/repo/refs-client";
import type * as Repo from "@githost/repo/repo";
import type { LogEntry } from "../api";
import { onRepo, type People } from "./collab";
import { keptName } from "../restore";
import type { Services } from "../services/request";

/**
 * The updates a page reads: Recent activity shows 5 of those that are work (lib/queueref.ts
 * workRef), the rest find the viewer's recent pushes. 100, because in a repository agents land in,
 * most updates are plumbing (land.ts's refs/landing/…); still one call.
 */
export const LOG_LISTED = 100;

/** A pull request's own ref: repo's refs/reviews/<n>, or the gateway's refs/pull/<n>/head. */
const PULL_REF = /^refs\/(?:reviews\/(\d+)|pull\/(\d+)\/head)$/;

/** The newest LOG_LISTED ref updates, newest first: one call. */
export async function readLog(
  s: Services,
  repoId: number,
): Promise<readonly Repo.RefUpdate[]> {
  const page = await onRepo(s, "repo ref log", (a) =>
    RefsClient.logBefore(a, repoId, { limit: LOG_LISTED }),
  );
  return page.items;
}

/**
 * One page of the ref log, newest first: `limit` updates below seq `before` (from the newest when
 * absent), one ref's with `ref`, branches' and tags' with `work`. `next` is the next page's `before`, or null after the last. One call.
 */
export async function readLogPage(
  s: Services,
  repoId: number,
  q: {
    limit: number;
    before?: number | undefined;
    ref?: string | undefined;
    work?: boolean | undefined;
  },
): Promise<{ items: readonly Repo.RefUpdate[]; next: number | null }> {
  const page = await onRepo(s, "repo ref log", (a) =>
    RefsClient.logBefore(a, repoId, q),
  );
  const next = page.next === null ? NaN : Number(page.next);
  return {
    items: page.items,
    next: Number.isSafeInteger(next) && next > 0 ? next : null,
  };
}

/** The account ids the updates name: who made each, and whom an agent acts for. */
export function logIds(log: readonly Repo.RefUpdate[]): number[] {
  return log.flatMap((u) =>
    u.by === null
      ? []
      : u.by.ownerId === null
        ? [u.by.accountId]
        : [u.by.accountId, u.by.ownerId],
  );
}

/** Why it moved, in the gateway's words: a queue's merge into its base reads as a merge. */
const reasonOf = (r: Repo.RefUpdate["reason"]): LogEntry["reason"] =>
  r === "queue" ? "merge" : r;

/** One update as the pages draw it, its people named by `who`. */
export function logEntryOf(u: Repo.RefUpdate, who: People): LogEntry {
  const pull = PULL_REF.exec(u.ref);
  const number = pull === null ? undefined : Number(pull[1] ?? pull[2]);
  return {
    seq: u.seq,
    // An update made for no one (a scheduled job's) names no one.
    agent: u.by === null ? "" : who(u.by.accountId).login,
    kind: u.kind,
    ref: u.ref,
    old: u.old,
    new: u.new,
    at: u.at,
    reason: number === undefined ? reasonOf(u.reason) : "pull_request",
    ...(number === undefined ? {} : { pull_request: number }),
    // The tip a force push or deletion replaced, while repo keeps it (lib/repo/kept.ts).
    archived: u.kept && u.ref.startsWith("refs/") ? keptName(u) : null,
    on_behalf_of:
      u.by === null || u.by.ownerId === null
        ? null
        : { login: who(u.by.ownerId).login, id: u.by.ownerId },
  };
}

/**
 * The refs as the prompt reads them (recentPushes' `refs`): each ref's tip, marked `pull` where a
 * pull request's own ref in the log points at it, so a branch already proposed (its pull open or
 * merged) isn't offered again. The gateway's refs listing marked these; repo's doesn't, and the log
 * the page read holds the pull refs pushed beside the branches it offers.
 */
export function proposedTips(
  refs: readonly { name: string; oid: string }[],
  log: readonly LogEntry[],
): { name: string; oid: string; pull?: number }[] {
  const heads = new Map<string, number>();
  for (const l of log)
    if (l.pull_request !== undefined && l.new !== null && !heads.has(l.new))
      heads.set(l.new, l.pull_request);
  return refs.map((r) => {
    const pull = heads.get(r.oid);
    return pull === undefined
      ? { name: r.name, oid: r.oid }
      : { name: r.name, oid: r.oid, pull };
  });
}

/**
 * Each ref's tip as the log says it, for a page that doesn't read the refs: every ref update is
 * logged, so a ref's newest update in the log left it where it is (a deletion, at the zero id).
 */
export function logTips(
  log: readonly LogEntry[],
): { name: string; oid: string }[] {
  const tips = new Map<string, string>();
  // A ref's newest update keeps its new id: only a later one could have taken it back.
  for (const l of log)
    if (l.new !== null && !tips.has(l.ref)) tips.set(l.ref, l.new);
  return [...tips].map(([name, oid]) => ({ name, oid }));
}
