// Saying that a budget is running low, while there's time to add some, and that it's spent (program
// projects/product/issues/budget-running-low.md). It's the budget's agent that says it, for itself and
// everyone who spends from it.
//
// One message (budget/low) walks up from the agent, an account a step, to the nearest that can add
// money: 45 minutes of work left is told to an agent above, or the person when none can cover it; a day
// of it to the person alone, when no agent above can. Spent is told the same way, whoever was told it
// was low, and to the repository of the issue it was spent on (budget/spent), for its hooks.
//
// Spent is said once until money comes in, and low once until money comes in that leaves it no longer low
// (`funded`): who hears it knows it by that, so one told twice is heard once. The receivers never throw: a call that
// fails queues its own successor, and an account that can't be reached is passed over in the end.
import { isAgentId } from "@githost/directory/read";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Account from "../account/account.ts";
import * as SessionOps from "../session/session-ops.ts";
import * as UsageGoalOps from "../usage/usage-goal-ops.ts";
import * as BudgetClient from "./budget-client.ts";
import * as BudgetOps from "./budget-ops.ts";
import * as BudgetSpendOps from "./budget-spend-ops.ts";
import * as Budget from "./budget.ts";
import * as Ledger from "./ledger.ts";
import * as LedgerSql from "./ledger-sql.ts";

const TRIES = 6;
const RETRY_MS = 5_000;

const queueLow = (
  context: Account.Context,
  horizon: Budget.Horizon,
  funded: number,
): void =>
  QueueSql.ensure<Budget.LowMessage>(
    context.sql,
    { type: "budget/low", horizon, funded, hop: 0, via: null },
    { priority: Queue.PRIORITY_BACKGROUND },
  );

/**
 * The entry that used the budget up: `by` is what an agent spent, and that agent's chain; undefined
 * when the money was handed on.
 * Nobody is asked for money for an agent somebody cut off. In the transaction of the entry.
 */
function noteSpent(
  context: Account.Context,
  books: Ledger.Books,
  by:
    | { readonly entry: Ledger.Entry; readonly chain: readonly number[] }
    | undefined,
): void {
  if (BudgetOps.isHalted(context)) return;
  const funded = books.fundedAt;
  queueLow(context, "spent", funded);
  const goal = by?.entry.goal ?? null;
  if (by !== undefined && goal !== null && UsageGoalOps.isTold(goal))
    QueueSql.ensure<Budget.SpentMessage>(
      context.sql,
      {
        type: "budget/spent",
        goal,
        agentId: by.entry.agentId,
        chain: by.chain,
        funded,
      },
      { priority: Queue.PRIORITY_BACKGROUND },
    );
  if (BudgetOps.isUp(context))
    BudgetOps.noteTell(context, {
      to: books.self,
      news: "exhausted",
      by: null,
      title:
        "Budget: spent. Nothing more is sent to the model until it's funded, and whoever can fund it has been told",
      at: Date.now(),
    });
}

/**
 * After a spend: queue the telling when the money is running low. An agent above that could cover a day
 * when last asked may have handed that on since, so they're asked again. In the transaction of the spend.
 */
function noteLow(
  context: Account.Context,
  books: Ledger.Books,
  now: number,
): void {
  if (BudgetOps.isHalted(context)) return;
  const low = Budget.lowOf(Ledger.stateOf(books), Ledger.paceOf(books, now));
  const { asked, eased } = books;
  if (
    low.day &&
    (asked.day !== eased.day || now - asked.dayAt >= Budget.ASK_AGAIN_MS)
  ) {
    asked.day = eased.day;
    asked.dayAt = now;
    queueLow(context, "day", eased.day);
  }
  if (low.soon && asked.soon !== eased.soon) {
    asked.soon = eased.soon;
    queueLow(context, "soon", eased.soon);
  }
}

/** The budget/spent message: the issue's repository hears it, for its hooks (2 calls). */
async function tellSpent(
  context: Account.Context,
  message: Budget.SpentMessage,
): Promise<void> {
  await UsageGoalOps.tellSpent(context, message);
}

/** A length of time as a person says it: to five minutes under two hours, then in hours. */
function about(hours: number): string {
  const minutes = Math.max(5, Math.round((hours * 60) / 5) * 5);
  return minutes < 120
    ? "about " + String(minutes) + " minutes"
    : "about " + String(Math.round(hours)) + " hours";
}

/** GET /budget/spare, at an account above: whether it can act, and what it could hand on now. */
async function spare(access: Account.ContextAccess): Promise<Budget.Spare> {
  const { context } = access;
  const { entity } = context;
  const session = SessionOps.compactOf(context);
  // One whose session was stopped takes nothing until it's started again; one that never had a
  // session here may be working elsewhere, and hears.
  const stopped = session.state === "none" && session.since !== null;
  const { state, spentAt } = await BudgetSpendOps.standing(context, access.rid);
  const left = Budget.headroomOf(state);
  return {
    login: entity.login,
    able: !BudgetOps.isHalted(context) && spentAt === null && !stopped,
    spare: left === null ? null : Math.max(0, left),
  };
}

/** What the agent has left and how long that is, for whoever is told. */
function leftLine(
  state: Budget.State,
  pace: Budget.Pace,
  day: boolean,
  whose: "its" | "your" = "its",
): string {
  const left = Math.max(0, Budget.headroomOf(state) ?? 0);
  const own = state.allotted === 0 ? "" : " of " + whose + " own";
  const rest =
    state.allotted === 0 || state.budget === null
      ? ""
      : " (" +
        Budget.usd(state.allotted) +
        " of " +
        whose +
        " " +
        Budget.usd(state.budget) +
        " is with " +
        whose +
        " agents)";
  return day
    ? Budget.usdDown(left) +
        own +
        " left" +
        rest +
        ", and spent " +
        Budget.usdDown(pace.lastDay) +
        " in the last day"
    : Budget.usdDown(left) +
        own +
        " left" +
        rest +
        ", " +
        about(left / Math.max(1, pace.perHour)) +
        " at " +
        whose +
        " pace";
}

/** Where the walk goes next: nowhere, the next account up, or the same one later. */
type Step = "done" | "up" | "again";

/**
 * The budget/low message, at the budget's agent. Nothing when it has been given more since, or has run
 * out (that's said on its own). Never throws.
 */
async function tellLow(
  context: Account.Context,
  message: Budget.LowMessage,
): Promise<void> {
  const { entity, sql } = context;
  const self = entity.accountId;
  const books = LedgerSql.booksOf(context);
  const { horizon, funded, hop } = message;
  // Spent: told while that stands, whoever was told it was low.
  const spent = horizon === "spent";
  const since = spent ? books.fundedAt : books.eased[horizon];
  if (entity.type !== "Bot" || since !== funded || !books.limited) return;
  if ((books.exhaustedAt !== null) !== spent) return;
  if (BudgetOps.isHalted(context)) {
    // Forgotten, so it's said if the agent is started again and still low.
    books.asked.soon = null;
    books.asked.day = null;
    return;
  }
  const chain = BudgetOps.treeOf(context).chain;
  const to = chain[hop];
  if (to === undefined) return;
  const at = Date.now();
  const state = Ledger.stateOf(books);
  const pace = Ledger.paceOf(books, at);
  const line = leftLine(state, pace, horizon === "day");
  const yours = leftLine(state, pace, false, "your");
  const access = { context, rid: crypto.randomUUID() };
  let via = message.via;
  let step: Step;
  try {
    if (isAgentId(to)) {
      const above = await BudgetClient.getSpare(
        await BudgetOps.budgetAccess(context, self, access.rid),
        { accountId: to },
      );
      const need = horizon === "soon" ? pace.perHour : pace.lastDay;
      // Spent, any money at all lets it go on.
      const covers =
        above.able &&
        (above.spare === null ||
          (spent ? above.spare > 0 : above.spare >= need));
      if (!covers) {
        step = "up";
        via = above.login;
      } else if (horizon === "day") step = "done";
      else {
        const told = await BudgetOps.tell(access, {
          to,
          news: spent ? "exhausted" : "low",
          by: self,
          title:
            (spent
              ? BudgetOps.spentTitle(entity.login, state)
              : entity.login + " has " + line) +
            (via === null
              ? spent
                ? ": fund it to let it go on"
                : ". Add to its budget to keep it going"
              : ". " +
                via +
                " can't cover it: add to " +
                via +
                "'s budget so it can"),
          at,
          once: funded,
        });
        step = told ? "done" : "again";
        if (told && !spent)
          await tellSelf(access, yours, above.login, { at, once: funded });
      }
    } else if (spent) {
      const told = await BudgetOps.tell(access, {
        to,
        news: "exhausted",
        by: self,
        title:
          BudgetOps.spentTitle(entity.login, state) +
          (hop === 0 ? "" : ". No agent above it can cover it") +
          ": fund it to let it go on",
        at,
        once: funded,
      });
      step = told ? "done" : "again";
    } else {
      // Told a day ahead, they don't hear it again when it's close (`once`). The agent hears now that it's close.
      const told = await BudgetOps.tell(access, {
        to,
        news: "low",
        by: self,
        title:
          entity.login +
          " has " +
          line +
          (horizon === "day" ? ", so it may stop before tomorrow" : "") +
          (hop === 0 ? "" : ". No agent above it can cover it") +
          ". Add to its budget to keep it going",
        at,
        once: books.eased.day,
      });
      step = told ? "done" : "again";
      if (told && horizon === "soon")
        await tellSelf(access, yours, null, { at, once: funded });
    }
  } catch (error) {
    console.error("budget/low: " + String(to) + ": " + String(error));
    step = "again";
  }
  if (step === "done") return;
  const tries = step === "again" ? (message.tries ?? 0) + 1 : 0;
  const next = step === "up" || tries >= TRIES ? hop + 1 : hop;
  if (next >= chain.length) return;
  QueueSql.enqueue<Budget.LowMessage>(
    sql,
    {
      type: "budget/low",
      horizon,
      funded,
      hop: next,
      via,
      tries: next === hop ? tries : 0,
    },
    {
      priority: Queue.PRIORITY_BACKGROUND,
      scheduled: Date.now() + (next === hop ? RETRY_MS * 2 ** (tries - 1) : 0),
    },
  );
}

/** Tell the agent itself that it's low and who was told, so it can say what it needs. */
async function tellSelf(
  access: BudgetOps.TellAccess,
  line: string,
  told: string | null,
  when: Pick<BudgetOps.News, "at" | "once">,
): Promise<void> {
  const { entity } = access.context;
  await BudgetOps.tell(access, {
    to: entity.accountId,
    news: "low",
    by: null,
    title:
      "Budget: you have " +
      line +
      ". " +
      (told === null
        ? "The person you work for has been told"
        : told + " has been told") +
      ". If you need more to finish, tell them how much, and what's waiting on it",
    ...when,
  });
}

export { noteLow, noteSpent, spare, tellLow, tellSpent };
