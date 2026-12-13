// Presence (program project/notify: no push to someone already looking). The issue and pull
// request pages read their conversation through GET …/issues/:n/page, which tells the viewer's
// Inbox once per page view (issues/routes.ts). The Inbox marks that subject's thread read, as
// GitHub does, and remembers for VIEWING_MS that its owner is looking at it: a push for the
// subject in that window is dropped, not delayed. DO-local SQL only; no subrequests.

/** How long one page view counts as looking at the subject. */
export const VIEWING_MS = 5 * 60_000;

/** The subject types a number can name in one repository (events/inbox.ts deliver keys). */
const TYPES = ["Issue", "PullRequest"] as const;

/** The thread keys a page of `repo` (`owner/name`) number `n` could be showing, lowercased. */
export const viewingKeys = (repo: string, n: number): string[] =>
  TYPES.map((t) => `${repo}|${t}|${String(n)}`.toLowerCase());

/**
 * Record that the subject is on screen until `now + VIEWING_MS`, forget expired rows, and mark
 * its thread read. Returns whether a thread was marked read.
 */
export function markViewing(
  sql: SqlStorage,
  repo: string,
  n: number,
  now: number,
): boolean {
  const keys = viewingKeys(repo, n);
  sql.exec("DELETE FROM viewing WHERE until <= ?", now);
  for (const k of keys)
    sql.exec(
      "INSERT INTO viewing (key, until) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET until = excluded.until",
      k,
      now + VIEWING_MS,
    );
  return (
    sql.exec(
      "UPDATE threads SET unread = 0, last_read_at = ? WHERE lower(key) IN (?, ?) AND unread = 1 AND done = 0",
      now,
      ...keys,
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
