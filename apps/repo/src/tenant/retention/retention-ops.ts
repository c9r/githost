// The Tenant's retention (design/tenant.md, `retention/prune`): the feed keeps 90 days, as does a
// home's copy of its agents' activity, the review index drops what closed more than 90 days ago,
// and rejected events go with the feed's window. What landed is kept nine days (landed.ts).
// Pruning goes in bounded steps, however much a day wrote: one step deletes at most PRUNE_PAGE rows
// of each table in one transaction, with no call. A full page queues the next step at once, and
// one that comes up short leaves the next look a day away while anything prunable remains.
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as FeedSql from "../feed/feed-sql.ts";
import * as IngestSql from "../ingest/ingest-sql.ts";
import * as Landed from "../landed/landed.ts";
import * as LandedSql from "../landed/landed-sql.ts";
import * as ReviewsSql from "../reviews/reviews-sql.ts";
import * as ViewsSql from "../views/views-sql.ts";
import type * as Tenant from "../tenant.ts";
import * as RetentionSql from "./retention-sql.ts";

/** What the feed and the review index keep. */
const KEEP_MS = 90 * 24 * 3600_000;
/** How often retention looks while anything is held. */
const PRUNE_EVERY_MS = 24 * 3600_000;
/** The most rows of each table one prune deletes. */
const PRUNE_PAGE = 1000;

/** Queue a prune for `at`, unless one is due by then: the mark is retention_state's due time. */
function arm(context: Tenant.Context, at: number): void {
  const due = RetentionSql.selectPruneDue(context.sql);
  if (due !== null && due <= at) return;
  RetentionSql.setPruneDue(context.sql, at);
  QueueSql.enqueue(
    context.sql,
    { type: "retention/prune" },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: at },
  );
}

/** Something prunable was written: a prune within a day, if none is queued. */
function written(context: Tenant.Context, now: number): void {
  if (RetentionSql.selectPruneDue(context.sql) === null)
    arm(context, now + PRUNE_EVERY_MS);
}

/** `retention/prune`, one step: clear the mark, prune a page of each, and queue the next. */
function prune(context: Tenant.Context, now: number): void {
  const { sql } = context;
  context.storage.transactionSync(() => {
    RetentionSql.setPruneDue(sql, null);
    const cutoff = now - KEEP_MS;
    const full = [
      FeedSql.pruneEvents(sql, cutoff, PRUNE_PAGE),
      ReviewsSql.pruneClosed(sql, cutoff, PRUNE_PAGE),
      IngestSql.pruneRejected(sql, cutoff, PRUNE_PAGE),
      ViewsSql.pruneActed(sql, cutoff, PRUNE_PAGE),
      LandedSql.prune(sql, now - Landed.KEEP_MS, PRUNE_PAGE),
    ].some((n) => n === PRUNE_PAGE);
    if (full) arm(context, now);
    else if (
      FeedSql.anyEvents(sql) ||
      ReviewsSql.anyClosed(sql) ||
      IngestSql.anyRejected(sql) ||
      ViewsSql.anyActed(sql) ||
      LandedSql.any(sql)
    )
      arm(context, now + PRUNE_EVERY_MS);
  });
}

export { KEEP_MS, prune, written };
