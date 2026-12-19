// The budget aspect's queued work: money on its way to another budget, what a budget that couldn't be
// reached is owed, who's told that one is running low, spent, changed or raised, and closing the days
// gone by.
import * as Queue from "@githost/lib/queue";
import type * as Account from "../account/account.ts";
import type * as Budget from "./budget.ts";
import * as BudgetLowOps from "./budget-low-ops.ts";
import * as BudgetMoneyOps from "./budget-money-ops.ts";
import * as BudgetOps from "./budget-ops.ts";
import * as BudgetSpendOps from "./budget-spend-ops.ts";
import * as BudgetToldOps from "./budget-told-ops.ts";

type BudgetMessage =
  | Budget.CloseMessage
  | Budget.LandMessage
  | Budget.LowMessage
  | Budget.RaisedMessage
  | Budget.SpendMessage
  | Budget.SpentMessage
  | Budget.TellMessage
  | Budget.ToldMessage;

const budgetPolicies: Queue.Policies<BudgetMessage> = {
  "budget/land": {
    kind: "must-not-be-lost",
    why: "Money that left one budget and hasn't reached the other: lost, it's in neither. Queued in the transaction that took it out. Landing is by the entry's id, so a retry counts once. The receiver never throws, and queues itself again until it lands.",
    cost: BudgetSpendOps.MAX_PASSES,
  },
  "budget/spend": {
    kind: "must-not-be-lost",
    why: "What a call to Claude cost, when its budget couldn't be reached as it ended: lost, it was spent by nobody. Each entry counts once, by its id. The receiver never throws: a failure queues itself again for two days.",
    cost: BudgetSpendOps.MAX_PASSES,
  },
  "budget/low": {
    kind: "must-not-be-lost",
    why: "Nothing says it again before the money is gone, or, once it's spent, again at all. Queued because it asks each account above in turn, and the spend that found it low makes no call for it. The receiver never throws: a call that fails queues its own successor, and an account that can't be reached is passed over in the end.",
    cost: 3,
  },
  "budget/spent": {
    kind: "may-be-dropped",
    why: "The issue's repository hears that the budget was used up, for its hooks: a courtesy, since whoever can fund it is told by budget/low. Queued so a spend answers without waiting on the repository. It throws on a failure, so the queue tries it again.",
    cost: 2,
  },
  "budget/raised": {
    kind: "must-not-be-lost",
    why: "A raise is all that wakes the agents that the spent budget stopped; nothing else tells them. Queued because they may be many: a page at a time, each its own message, of 8 (budget-spend-ops.ts RAISED_PAGE), one call each. The receiver never throws: a page that fails queues itself again, and is passed over in the end.",
    cost: 8,
  },
  "budget/tell": {
    kind: "must-not-be-lost",
    why: "A fund, set or lowering is told to the agent only by this, and a plugin stopped on its own count goes on only when it hears it. Queued so the act answers without waiting on the agent's Inbox. The receiver never throws: a failed tell queues itself again, and is passed over in the end.",
    cost: 1,
  },
  "budget/told": {
    kind: "must-not-be-lost",
    why: "The only way the owner's listing hears what an agent at rest spent last, or that its budget ran out: lost, the mark that one is queued keeps the next from being. The receiver never throws: a budget that can't be read is asked again in five minutes.",
    cost: BudgetSpendOps.MAX_USED_BUDGETS,
    rows: { read: 40, written: 14 },
  },
  "budget/close": {
    kind: "may-be-dropped",
    why: "Days gone by are closed into an entry each, so a ledger stays small to read. Dropped, the next spend queues it again. Local SQL only.",
    cost: 0,
  },
};

async function receiveBudgetMessage(
  access: Queue.ReceiveAccess<Account.Context>,
  message: BudgetMessage,
): Promise<void> {
  const { context } = access;
  switch (message.type) {
    case "budget/land":
      return await BudgetMoneyOps.receiveLand(context, message);
    case "budget/spend":
      return await BudgetSpendOps.receiveSpend(context, message);
    case "budget/low":
      return await BudgetLowOps.tellLow(context, message);
    case "budget/spent":
      return await BudgetLowOps.tellSpent(context, message);
    case "budget/raised":
      return await BudgetSpendOps.tellRaised(context, message);
    case "budget/tell":
      return await BudgetOps.receiveTell(context, message);
    case "budget/told":
      return await BudgetToldOps.tell(context);
    case "budget/close":
      return BudgetSpendOps.receiveClose(context);
    default:
      return Queue.unknownMessage(message);
  }
}

export type { BudgetMessage as Message };
export { budgetPolicies as policies, receiveBudgetMessage as receive };
