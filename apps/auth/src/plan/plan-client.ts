// The plan aspect's typed client (backend-client).
// One function per route in routes.ts, each one subrequest. The caller passes the credential the
// route accepts as `access.token`: a seal it minted, or a raw credential on the exchange routes.

import * as Client from "../client.ts";
import { query } from "../client.ts";
import type * as Account from "../account/account.ts";
import type * as Plan from "./plan.ts";

/** `GET /plan/usage`: usage against the plan. */
async function getPlanUsage(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<Plan.Usage> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/plan/usage",
    null,
  );
  return response.json<Plan.Usage>();
}

/** `PUT /plan`: set the plan; answers once its Tenant has the limits. */
async function setPlan(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Plan.Change,
): Promise<Plan.Set> {
  const response = await Client.callAccount(access, ref, "PUT", "/plan", {
    json: body,
  });
  return response.json<Plan.Set>();
}

/** `GET /billing`: the subscription. */
async function getBilling(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<Plan.BillingView> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/billing",
    null,
  );
  return response.json<Plan.BillingView>();
}

/** `POST /billing/checkout`: a Stripe Checkout URL. */
async function startCheckout(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Plan.BillingCheckoutBody,
): Promise<Plan.BillingRedirect> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/billing/checkout",
    { json: body },
  );
  return response.json<Plan.BillingRedirect>();
}

/** `POST /billing/portal`: a Stripe billing portal URL. */
async function openBillingPortal(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Plan.BillingPortalBody,
): Promise<Plan.BillingRedirect> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/billing/portal",
    { json: body },
  );
  return response.json<Plan.BillingRedirect>();
}

/** `POST /billing/stripe`: a Stripe event, its signature checked (auth `stripe`). */
async function acceptStripeEvent(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Plan.BillingEventPointer,
): Promise<Plan.BillingAcceptance> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/billing/stripe",
    { json: body },
  );
  return response.json<Plan.BillingAcceptance>();
}

/** `GET /notice`: the account's current notice. */
async function getNotice(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<Plan.NoticeView> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/notice",
    null,
  );
  return response.json<Plan.NoticeView>();
}

/** `GET /notices`: the account's notices, newest first. */
async function listNotices(
  access: Client.AccountAccess,
  ref: Account.Ref,
  q: { readonly before: number | null; readonly limit: number | null },
): Promise<Plan.NoticeList> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/notices" + query(q),
    null,
  );
  return response.json<Plan.NoticeList>();
}

export {
  getPlanUsage,
  setPlan,
  getBilling,
  startCheckout,
  openBillingPortal,
  acceptStripeEvent,
  getNotice,
  listNotices,
};
