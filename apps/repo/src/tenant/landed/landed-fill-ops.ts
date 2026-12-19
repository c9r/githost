// Filling what landed with the days before its tables were made, from the feed, so the first reads
// aren't an empty week: newest first, a page of the feed a landed/fill message, until a page is older
// than what's kept. The migration only notes where to start, so a wake costs the same whatever the
// feed holds, and a page that fails is the queue's to retry while the Tenant answers everything else.
// Until it's done a read's total says it's partial. The feed doesn't say which issue a pull request
// closed, so each of those is its own outcome.
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Tenant from "../tenant.ts";
import * as LandedOps from "./landed-ops.ts";
import * as LandedSql from "./landed-sql.ts";
import * as Landed from "./landed.ts";

/** Feed events one message reads: about 1 row read each, and 6 read and 3 written a landing. */
const FILL_PAGE = 500;

/** landed/fill: the next page of the feed. */
interface LandedFillMessage {
  readonly type: "landed/fill";
}

const FILL: LandedFillMessage = { type: "landed/fill" };

/** Count the next page's landings, and queue the rest. */
function step(context: Tenant.Context, now: number): void {
  const { sql } = context;
  context.storage.transactionSync(() => {
    const before = LandedSql.fillBefore(sql);
    if (before === null) return;
    const oldest = now - Landed.KEEP_MS;
    const page = LandedSql.selectFeedPage(sql, before, FILL_PAGE);
    for (const e of page)
      if (e.kind !== null && e.at > oldest)
        LandedOps.landed(
          context,
          e.repoId,
          e.kind === "pull"
            ? { kind: "pull", number: e.number, pull: e.number }
            : { kind: "push", number: 0, pull: null },
          e.at,
          now,
        );
    const last = page.at(-1);
    const more =
      last !== undefined &&
      page.length === FILL_PAGE &&
      // Repositories' events interleave, so times aren't quite in seq's order: a whole page is.
      page.some((e) => e.at > oldest);
    LandedSql.setFillBefore(sql, more ? last.seq : null);
    if (more)
      QueueSql.enqueue(sql, FILL, { priority: Queue.PRIORITY_BACKGROUND });
  });
}

/** At a wake: the fill's message, when it isn't done and none waits. */
function resume(context: Tenant.Context): void {
  if (LandedSql.fillBefore(context.sql) === null) return;
  QueueSql.ensure(context.sql, FILL, { priority: Queue.PRIORITY_BACKGROUND });
}

export type { LandedFillMessage as FillMessage };
export { FILL_PAGE, resume, step };
