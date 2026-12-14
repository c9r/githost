// Presence (program project/notify: no push to someone already looking). A page showing a subject
// tells the viewer's Inbox once per page view, from the one read that page makes anyway:
// GET …/issues/:n/page for an issue (issues/routes.ts), GET …/pulls/:n/page for every tab of a
// pull request (pulls/routes.ts), GET …/conversations/file:<path> for an issue file. The Inbox
// marks that subject's thread read, as GitHub does, and remembers for VIEWING_MS that its owner
// is looking at it: a push for the subject in that window is dropped, not delayed. DO-local SQL
// only; no subrequests but the one call.

import type { SqlStorage } from "@cloudflare/workers-types";
import { inboxStub } from "../events/notify";
import type { CollabCtx } from "../issues/http";
import { fullOf } from "../search/names";

/** How long one page view counts as looking at the subject. */
export const VIEWING_MS = 5 * 60_000;

/** What a thread is about, as its key names it: a numbered issue or pull request, or an issue file. */
export type SubjectType = "Issue" | "PullRequest" | "File";

/**
 * A subject's thread key, `owner/name|Type|id` (`acme/atlas|Issue|12`, `acme/atlas|File|issues/x.md`):
 * the Inbox's threads, mutes and presence all name a subject by it. `repo` is `owner/name`.
 */
export const threadKey = (
  repo: string,
  type: string,
  id: string | number,
): string => `${repo}|${type}|${String(id)}`;

/**
 * The caller has the subject on screen: one call to their Inbox, for a signed-in caller only. A
 * failure is logged; the page never waits on it failing. `c.repo` is the route's handle.
 */
export async function viewing(
  c: Pick<CollabCtx, "env" | "actor" | "actorId" | "repo">,
  type: SubjectType,
  id: string | number,
): Promise<void> {
  if (c.actorId === null) return;
  try {
    await inboxStub(c.env, c.actor.name).viewing(
      threadKey(fullOf(c.repo), type, id),
    );
  } catch (e) {
    console.warn("presence: the Inbox didn't take the page view", e);
  }
}

/**
 * Record that the subject (`key`, a thread key) is on screen until `now + VIEWING_MS`, forget
 * expired rows, and mark its thread read. Returns whether a thread was marked read.
 */
export function markViewing(
  sql: SqlStorage,
  key: string,
  now: number,
): boolean {
  const k = key.toLowerCase();
  sql.exec("DELETE FROM viewing WHERE until <= ?", now);
  sql.exec(
    "INSERT INTO viewing (key, until) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET until = excluded.until",
    k,
    now + VIEWING_MS,
  );
  return (
    sql.exec(
      "UPDATE threads SET unread = 0, last_read_at = ? WHERE lower(key) = ? AND unread = 1 AND done = 0",
      now,
      k,
    ).rowsWritten > 0
  );
}

/** Drop the queued pushes for subjects their owner is looking at. */
export function dropViewedPushes(sql: SqlStorage, now: number): void {
  sql.exec(
    `DELETE FROM push_queue WHERE thread IN (
       SELECT t.id FROM viewing v JOIN threads t ON lower(t.key) = v.key WHERE v.until > ?)`,
    now,
  );
}
