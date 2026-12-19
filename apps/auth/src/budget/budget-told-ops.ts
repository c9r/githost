// The agent's spend as its home Tenant hears it (account/spend, MECHANISMS.md §1's listing row): its
// budget as its own pages say it, or, for one that spends from a budget above, what it has spent. Money
// moving, or a budget used up, is told at once; spend alone at most every SPEND_EVERY_MS, the last of a
// burst included. One budget/told message does it, since what an agent spent from a budget above is in
// that budget's ledger (1 call each). A spend with a telling already queued writes nothing here.
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Account from "../account/account.ts";
import * as SessionOps from "../session/session-ops.ts";
import * as StreamOps from "../stream/stream-ops.ts";
import * as BudgetOps from "./budget-ops.ts";
import type * as Budget from "./budget.ts";
import * as LedgerSql from "./ledger-sql.ts";

/** Spend alone is told at most this often; a telling that failed is tried again after as long. */
const SPEND_EVERY_MS = 5 * 60_000;

/** Queue the telling for `at`, unless one is due by then. In the caller's transaction. */
function queue(context: Account.Context, at: number): void {
  const { sql, entity } = context;
  const dueAt = LedgerSql.selectTold(sql, entity.accountId)?.dueAt ?? null;
  if (dueAt !== null && dueAt <= at) return;
  LedgerSql.setToldDue(sql, entity.accountId, at);
  QueueSql.ensure<Budget.ToldMessage>(
    sql,
    { type: "budget/told" },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: at },
  );
}

/**
 * Its money moved, or it was used up: its home hears now, and whether that stops it or lets it go on.
 * In the transaction of the change.
 */
function moved(context: Account.Context): void {
  if (context.entity.type !== "Bot") return;
  queue(context, Date.now());
  SessionOps.restop(context);
}

/** It spent: its home hears when it last heard long enough ago. In a transaction. */
function spent(context: Account.Context): void {
  const { sql, entity } = context;
  if (entity.type !== "Bot") return;
  const toldAt = LedgerSql.selectTold(sql, entity.accountId)?.toldAt ?? 0;
  queue(context, Math.max(Date.now(), toldAt + SPEND_EVERY_MS));
}

/** Its home is to hear what stands, whatever it was told. In a transaction. */
function retell(context: Account.Context): void {
  LedgerSql.forgetTold(context.sql, context.entity.accountId);
  moved(context);
}

/**
 * The budget/told message: record what stands, unless it's what was told last. Never throws: a budget
 * above that can't be read now is asked again later.
 */
async function tell(context: Account.Context): Promise<void> {
  const { sql, storage, entity } = context;
  const { accountId } = entity;
  if (entity.type !== "Bot") return;
  // Cleared before anything is awaited: a spend meanwhile queues the next.
  LedgerSql.setToldDue(sql, accountId, null);
  let state: Budget.State;
  try {
    state = await BudgetOps.askShownState(context, crypto.randomUUID());
  } catch (error) {
    console.error("budget/told:", accountId, error);
    storage.transactionSync(() => queue(context, Date.now() + SPEND_EVERY_MS));
    return;
  }
  const { spent, budget, allotted, exhaustedAt } = state;
  const told = LedgerSql.selectTold(sql, accountId);
  const own = told?.own ?? 0;
  const said = JSON.stringify({ spent, budget, allotted, exhaustedAt, own });
  const before = told?.said ?? null;
  // Nothing to say of one that has no budget and never spent.
  if (said === before || (before === null && budget === null && spent === 0))
    return;
  const now = Date.now();
  storage.transactionSync(() => {
    LedgerSql.setTold(sql, accountId, now, said);
    StreamOps.record(
      context,
      {
        type: "account/spend",
        accountId,
        spent,
        budget,
        allotted,
        exhaustedAt,
        own,
        ownSince: told?.ownSince ?? null,
      },
      now,
    );
    StreamOps.schedulePending(context, now);
  });
}

export { SPEND_EVERY_MS, moved, retell, spent, tell };
