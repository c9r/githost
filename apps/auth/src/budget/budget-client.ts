// The budget aspect's typed client (backend-client).
// One function per route in routes.ts, each one subrequest. The caller passes the credential the
// route accepts as `access.token`: a seal it minted, or a raw credential on the exchange routes.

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

/** `PUT /budget/children/:id`: allot a child agent a budget. */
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

export { getBudget, allotBudget, fundBudget };
