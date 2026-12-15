// A repository's newest ref updates (repo's GET /log?before=&limit=, newest first) as the pages
// draw them (lib/api.ts LogEntry, the gateway's GET .../log): RepoSide's "Recent activity" and the
// "Compare & pull request" prompt (lib/propose.ts recentPushes). Repo names who made each update by
// account id, so a page names them in its one directory batch (logIds, then people()).
//
// Bounds, in subrequests: readLog 1.

import * as RefsClient from "@githost/repo/refs-client";
import type * as Repo from "@githost/repo/repo";
import type { LogEntry } from "../api";
import { onRepo, type People } from "./collab";
import type { Services } from "../services/request";

/** The updates a page reads: Recent activity shows 5, the rest find the viewer's recent pushes. */
export const LOG_LISTED = 30;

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
    if (l.pull_request !== undefined && !heads.has(l.new))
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
  for (const l of log) if (!tips.has(l.ref)) tips.set(l.ref, l.new);
  return [...tips].map(([name, oid]) => ({ name, oid }));
}
