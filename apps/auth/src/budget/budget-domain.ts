// The budget aspect's routes (backend-routing), at an agent's own object: its budget and ledger, what
// it's asked before a call and told after one, and money moving in and out of it.
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as BudgetLowOps from "./budget-low-ops.ts";
import * as BudgetMessages from "./budget-messages.ts";
import * as BudgetMoneyOps from "./budget-money-ops.ts";
import * as BudgetOps from "./budget-ops.ts";
import * as BudgetSpendOps from "./budget-spend-ops.ts";

/** GET /budget?before=&limit=: how it stands and a page of the ledger. */
async function getBudget(
  access: Account.ContextAccess,
  url: URL,
): Promise<Response> {
  return AccountOps.json(await BudgetOps.getBudget(access, url.searchParams));
}

/** GET /budget/reader: whether the caller may read this agent's budget (program #389). */
async function getReader(access: Account.ContextAccess): Promise<Response> {
  return AccountOps.json(await BudgetOps.readerOf(access));
}

/** GET /budget/readers?ids=: at an owner, which of its agents the caller may read the budget of (program #389). */
async function getReaders(
  access: Account.ContextAccess,
  url: URL,
): Promise<Response> {
  return AccountOps.json(await BudgetOps.readersOf(access, url.searchParams));
}

/** GET /budget/spare: whether this agent can act on money now, and what it could hand on. */
async function getSpare(access: Account.ContextAccess): Promise<Response> {
  return AccountOps.json(await BudgetLowOps.spare(access));
}

/** GET /budget/used: what an agent used from this budget. */
function getUsed(access: Account.ContextAccess, url: URL): Response {
  return AccountOps.json(BudgetSpendOps.getUsed(access, url.searchParams));
}

/** POST /budget/ask: may a call to Claude go? */
async function postAsk(access: Account.ContextAccess): Promise<Response> {
  return AccountOps.json(await BudgetSpendOps.ask(access));
}

/** POST /budget/below/ask: how this budget stands, to an agent that spends from it. */
async function postBelowAsk(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = BudgetMessages.parseBelow(await AccountOps.readJson(request));
  return AccountOps.json(BudgetSpendOps.askBelow(access, body));
}

/** POST /budget/below/spend: what an agent spent from this budget. */
async function postBelowSpend(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = BudgetMessages.parseBelowSpend(
    await AccountOps.readJson(request),
  );
  return AccountOps.json(BudgetSpendOps.spendBelow(access, body, Date.now()));
}

/** POST /budget/above: a budget this agent spent from has something left again. */
async function postAbove(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = BudgetMessages.parseAbove(await AccountOps.readJson(request));
  await BudgetSpendOps.raised(access, body, Date.now());
  return new Response(null, { status: 204 });
}

/** POST /budget/fund: more budget for this agent, by a person. */
async function postFund(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = BudgetMessages.parseFund(await AccountOps.readJson(request));
  return AccountOps.json(await BudgetMoneyOps.fund(access, body, Date.now()));
}

/** PUT /budget: set it to a number. */
async function putBudget(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = BudgetMessages.parseSet(await AccountOps.readJson(request));
  return AccountOps.json(
    await BudgetMoneyOps.setBudget(access, body, Date.now()),
  );
}

/** PUT /budget/children/:id: hand an agent some of the budget this one spends from. */
async function putChild(
  access: Account.ContextAccess,
  id: string,
  request: Request,
): Promise<Response> {
  const childId = BudgetMessages.parseChildId(id);
  const body = BudgetMessages.parseFund(await AccountOps.readJson(request));
  return AccountOps.json(
    await BudgetMoneyOps.handOn(access, childId, body, Date.now()),
  );
}

/** POST /budget/fundable: may an agent fund this one? */
async function postFundable(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = BudgetMessages.parseFundable(await AccountOps.readJson(request));
  return AccountOps.json(
    await BudgetMoneyOps.fundable(access, body, Date.now()),
  );
}

/** POST /budget/give: an agent that spends from this budget hands some on. */
async function postGive(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = BudgetMessages.parseGive(await AccountOps.readJson(request));
  return AccountOps.json(BudgetMoneyOps.give(access, body, Date.now()));
}

/** POST /budget/land: money from another budget. */
async function postLand(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = BudgetMessages.parseLand(await AccountOps.readJson(request));
  return AccountOps.json(BudgetMoneyOps.land(access, body, Date.now()));
}

export {
  getBudget,
  getReader,
  getReaders,
  getSpare,
  getUsed,
  postAbove,
  postAsk,
  postBelowAsk,
  postBelowSpend,
  postFund,
  postFundable,
  postGive,
  postLand,
  putBudget,
  putChild,
};
