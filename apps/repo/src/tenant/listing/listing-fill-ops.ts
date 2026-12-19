// Filling the listing with the agents a Tenant was home to before it kept one. The first FIRST_PAGE
// are filled as the object first wakes with the table, before it answers anything; past them, a page
// of FILL_PAGE a listing/fill message. A fact about an agent whose row is still to come fills that one
// first (before), so the fact isn't lost. Until the last page the agents still to come are missing
// from the list, and the counts of who made how many are short; the last page counts them all again.
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Tenant from "../tenant.ts";
import * as ListingSql from "./listing-sql.ts";

/** Agents filled at the first wake: about 5 rows read and 6 written each. */
const FIRST_PAGE = 500;
/** Agents one listing/fill message fills. */
const FILL_PAGE = 100;

/** After a first page that failed, how long until it's tried again. */
const RETRY_MS = 5 * 60_000;

/** listing/fill: the next page of agents still to come. */
interface ListingFillMessage {
  readonly type: "listing/fill";
}

/** Fill the next `limit`, and queue the rest. */
function step(context: Tenant.Context, limit: number): void {
  const { sql, entity } = context;
  context.storage.transactionSync(() => {
    const after = ListingSql.fillAfter(sql);
    if (after === null) return;
    const ids = ListingSql.agentIdsAfter(sql, entity.tenantId, after, limit);
    for (const id of ids) ListingSql.fill(sql, entity.tenantId, id);
    const last = ids.at(-1);
    if (last !== undefined && ids.length === limit) {
      ListingSql.setFillAfter(sql, last);
      QueueSql.enqueue(
        sql,
        { type: "listing/fill" },
        { priority: Queue.PRIORITY_BACKGROUND },
      );
      return;
    }
    ListingSql.setFillAfter(sql, null);
    ListingSql.recount(sql);
  });
}

/**
 * At a wake: the first page, when none is in yet. After it, its messages carry on. One that fails
 * writes nothing and is tried again by message: the list is missing agents until then, and the
 * Tenant answers everything else.
 */
function resume(context: Tenant.Context): void {
  if (ListingSql.fillAfter(context.sql) !== 0) return;
  try {
    step(context, FIRST_PAGE);
  } catch (error) {
    console.error("listing: the first page wasn't filled", error);
    QueueSql.ensure(
      context.sql,
      { type: "listing/fill" },
      {
        priority: Queue.PRIORITY_BACKGROUND,
        scheduled: Date.now() + RETRY_MS,
      },
    );
  }
}

/** A fact of `accountId`'s is about to apply: its row first, if it's still to come. */
function before(context: Tenant.Context, accountId: number): void {
  const after = ListingSql.fillAfter(context.sql);
  if (after !== null && accountId > after)
    ListingSql.fill(context.sql, context.entity.tenantId, accountId);
}

export type { ListingFillMessage as FillMessage };
export { FILL_PAGE, FIRST_PAGE, before, resume, step };
