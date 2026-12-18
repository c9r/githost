// The log's window (MECHANISMS.md §6, rule 5): 90 days in rows, GitHub's events API's, and never a
// row the fan-out hasn't gone through. Older rows go to R2 as one immutable segment a page, indexed
// in event_segments, and leave the table, so the log's rows grow with its last 90 days and not with
// the repository's age. One page per retention step: a step that moved a full page is followed by
// the next at once, and otherwise the next is due when the oldest row left leaves its window.
import type * as Repo from "../repo/repo.ts";
import * as ReplicationOps from "../replication/replication-ops.ts";
import * as ReplicationSql from "../replication/replication-sql.ts";
import * as EventsSql from "./events-sql.ts";

/** How long the log keeps a row: GitHub's events API's 90 days. */
const EVENT_WINDOW_MS = 90 * 24 * 3600_000;

/** Rows one segment holds at most: one page, one R2 put. */
const SEGMENT_ROWS = 1000;

/** The segment's object key, under the repository's prefix in the packs bucket. */
function segmentKey(repoId: number, first: number, last: number): string {
  return (
    "r" +
    String(repoId) +
    "/events/" +
    String(first) +
    "-" +
    String(last) +
    ".jsonl"
  );
}

/**
 * Move one page of the log past its window to R2. When the next step is due: now when the page was
 * full, the oldest row's leaving otherwise, and undefined when the log is empty. One subrequest.
 */
async function moveExpired(
  context: Repo.Context,
  now: number,
): Promise<number | undefined> {
  const { sql } = context;
  // Only what every destination has: the fan-out's cursor, in rows.
  const fannedOut =
    Math.floor(
      (ReplicationSql.selectFanoutDone(sql) + 1) / ReplicationOps.SLOTS,
    ) - 1;
  const rows = EventsSql.selectExpired(
    sql,
    fannedOut,
    now - EVENT_WINDOW_MS,
    SEGMENT_ROWS,
  );
  const first = rows[0];
  const last = rows.at(-1);
  if (first === undefined || last === undefined) {
    const oldest = EventsSql.selectOldestAt(sql);
    return oldest === undefined ? undefined : oldest + EVENT_WINDOW_MS;
  }
  // The stream's own puts are machinery, and were sent: they aren't kept.
  const kept = rows.filter((r) => r.type !== "stream.put");
  const key = segmentKey(context.entity.repoId, first.seq, last.seq);
  if (kept.length > 0)
    await context.env.packs.put(
      key,
      kept
        .map((r) =>
          JSON.stringify({
            ...r,
            payload: JSON.parse(r.payload) as unknown,
            mentions:
              r.mentions === null ? null : (JSON.parse(r.mentions) as unknown),
          }),
        )
        .join("\n") + "\n",
      { httpMetadata: { contentType: "application/jsonl" } },
    );
  context.storage.transactionSync(() => {
    EventsSql.segmented(sql, {
      first: first.seq,
      last: last.seq,
      firstAt: first.at,
      lastAt: last.at,
      events: kept.length,
      key: kept.length > 0 ? key : "",
    });
  });
  if (rows.length === SEGMENT_ROWS) return now;
  const oldest = EventsSql.selectOldestAt(sql);
  return oldest === undefined ? undefined : oldest + EVENT_WINDOW_MS;
}

export { EVENT_WINDOW_MS, SEGMENT_ROWS, moveExpired, segmentKey };
