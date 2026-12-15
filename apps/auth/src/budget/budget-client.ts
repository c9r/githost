// The budget aspect's typed client (backend-client).
// One function per route in routes.ts, each one subrequest. The caller passes the credential the
// route accepts as `access.token`: a seal it minted, or a raw credential on the exchange routes.

import type { Principal } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import * as Client from "../client.ts";
import { query, segment } from "../client.ts";
import type * as Account from "../account/account.ts";
import type * as Budget from "./budget.ts";

/** `GET /budget`: the budget, spend and allotments, with a page of the ledger. */
async function getBudget(
  access: Client.AccountAccess,
  ref: Account.Ref,
  q: { readonly before: number | null; readonly limit: number | null },
): Promise<Budget.View> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/budget" + query(q),
    null,
  );
  return response.json<Budget.View>();
}

/** `GET /budget/reader`: whether the caller may read this agent's budget (program #389). */
async function getReader(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<Budget.Reader> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/budget/reader",
    null,
  );
  return response.json<Budget.Reader>();
}

/**
 * `GET /budget/readers?ids=`, at an owner: which of these agents of its (at most Budget.MAX_READERS)
 * the caller may read the budget of (program #389).
 */
async function getReaders(
  access: Client.AccountAccess,
  ref: Account.Ref,
  ids: readonly number[],
): Promise<Budget.Readers> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/budget/readers?ids=" + ids.join(","),
    null,
  );
  return response.json<Budget.Readers>();
}

/** `GET /budget/spare`: whether this agent can act on money now, and what it could hand on (auth `budget`). */
async function getSpare(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<Budget.Spare> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/budget/spare",
    null,
  );
  return response.json<Budget.Spare>();
}

/** `PUT /budget/children/:id`: hand an agent some of the budget this one spends from. */
async function allotBudget(
  access: Client.AccountAccess,
  ref: Account.Ref,
  id: string,
  body: Budget.AllotBody,
): Promise<Budget.Allotted> {
  const response = await Client.callAccount(
    access,
    ref,
    "PUT",
    "/budget/children/" + segment(id),
    { json: body },
  );
  return response.json<Budget.Allotted>();
}

/** `POST /budget/fund`: fund this agent. */
async function fundBudget(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Budget.FundBody,
): Promise<Budget.Funded> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/budget/fund",
    { json: body },
  );
  return response.json<Budget.Funded>();
}

/**
 * Fund `ref` as `by`, whichever way is theirs (1 call): an agent hands on some of the budget it spends
 * from, at its own Account (422 naming what's left when that's short); anyone else funds it directly.
 */
async function fundBy(
  access: Client.AccountAccess,
  by: Pick<Principal, "kind" | "id">,
  ref: Account.Ref,
  amount: number,
  was?: number | null,
  key?: string,
): Promise<Budget.Funded> {
  const body = {
    amount,
    ...(was === undefined ? {} : { was }),
    ...(key === undefined ? {} : { key }),
  };
  if (by.kind !== "agent") return await fundBudget(access, ref, body);
  const allotted = await allotBudget(
    access,
    { accountId: by.id },
    String(ref.accountId),
    body,
  );
  if (!allotted.allotted)
    throw new HttpError({
      status: 422,
      type: "invalid",
      message:
        "you can hand on at most $" +
        (Math.floor(allotted.short / 10_000) / 100).toFixed(2) +
        " now: that's all the budget you spend from has left",
    });
  return allotted.child;
}

/** `PUT /budget`: set the agent's budget to a number, from the one the caller saw. */
async function setBudget(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Budget.SetBody,
): Promise<Budget.SetAnswer> {
  const response = await Client.callAccount(access, ref, "PUT", "/budget", {
    json: body,
  });
  return response.json<Budget.SetAnswer>();
}

/** `POST /budget/ask`: may a call to Claude go, and whose budget takes its cost (auth `budget`). */
async function ask(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<Budget.Asked> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/budget/ask",
    null,
  );
  return response.json<Budget.Asked>();
}

/** `POST /budget/below/ask`, at a budget: how it stands to an agent that spends from it (auth `budget`). */
async function askBelow(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Budget.BelowBody,
): Promise<Budget.BelowAnswer> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/budget/below/ask",
    { json: body },
  );
  return response.json<Budget.BelowAnswer>();
}

/** `POST /budget/below/spend`, at a budget: what an agent spent from it (auth `budget`). */
async function spendBelow(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Budget.BelowSpendBody,
): Promise<Budget.BelowAnswer> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/budget/below/spend",
    { json: body },
  );
  return response.json<Budget.BelowAnswer>();
}

/** `POST /budget/give`, at the budget an agent hands money on from (auth `budget`). */
async function give(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Budget.GiveBody,
): Promise<Budget.Given> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/budget/give",
    { json: body },
  );
  return response.json<Budget.Given>();
}

/** `POST /budget/land`: money from another budget (auth `budget`). */
async function land(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Budget.LandBody,
): Promise<Budget.Landed> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/budget/land",
    { json: body },
  );
  return response.json<Budget.Landed>();
}

/** `POST /budget/fundable`, at an agent: may the agent on this seal fund it (auth `budget`). */
async function fundable(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Budget.FundableBody,
): Promise<Budget.Fundable> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/budget/fundable",
    { json: body },
  );
  return response.json<Budget.Fundable>();
}

/** `GET /budget/used`, at a budget: what an agent used from it, summed (auth `budget`). */
async function getUsed(
  access: Client.AccountAccess,
  ref: Account.Ref,
  q: {
    readonly agentId: number;
    readonly by: Budget.UsedBy;
    readonly since: string | null;
    readonly sessions: string | null;
  },
): Promise<Budget.Used[]> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/budget/used" + query({ ...q }),
    null,
  );
  return response.json<Budget.Used[]>();
}

/** `POST /budget/above`, at an agent: a budget it spent from has something left again. */
async function raisedAbove(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Budget.AboveBody,
): Promise<void> {
  await Client.callAccount(access, ref, "POST", "/budget/above", {
    json: body,
  });
}

export {
  allotBudget,
  ask,
  askBelow,
  fundBudget,
  fundBy,
  fundable,
  getBudget,
  getReader,
  getReaders,
  getSpare,
  getUsed,
  give,
  land,
  raisedAbove,
  setBudget,
  spendBelow,
};
