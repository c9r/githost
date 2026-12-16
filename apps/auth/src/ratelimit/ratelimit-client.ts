// The ratelimit aspect's typed client (backend-client).
// One function per route in routes.ts, each one subrequest. The caller passes the credential the
// route accepts as `access.token`: a seal it minted, or a raw credential on the exchange routes.

import * as Client from "../client.ts";
import type * as Account from "../account/account.ts";
import type * as Rate from "@githost/lib/ratelimit";

/** `POST /rate/late`: charge a request whose cost was known only at its end (`rate`). */
async function chargeLate(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Rate.LateCharge,
): Promise<void> {
  await Client.callAccount(access, ref, "POST", "/rate/late", { json: body });
}

/** `POST /rate/charge`: charge a request served on a seal of this account; the state to report. */
async function chargeRate(
  access: Client.AccountAccess,
  ref: Account.Ref,
  meter: Rate.Meter,
  credential: string,
): Promise<Rate.State> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/rate/charge",
    {
      json: { meter, credential },
    },
  );
  return response.json<Rate.State>();
}

/** `GET /rate`: the caps and buckets: an administrator. */
async function getRate(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<Rate.View> {
  const response = await Client.callAccount(access, ref, "GET", "/rate", null);
  return response.json<Rate.View>();
}

/** `PUT /rate`: set the caps. */
async function setRateCaps(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Rate.CapsChange,
): Promise<Rate.View> {
  const response = await Client.callAccount(access, ref, "PUT", "/rate", {
    json: body,
  });
  return response.json<Rate.View>();
}

/** `POST /rate/lease`: at an agent's owner, a lease on the bucket all its agents share. */
async function leaseRate(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: { readonly resource: "core" | "graphql"; readonly want: number },
): Promise<RateLeaseAnswer> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/rate/lease",
    {
      json: body,
    },
  );
  return response.json<RateLeaseAnswer>();
}

/** POST /rate/lease's answer: what it grants, and the owner's bucket after. */
interface RateLeaseAnswer {
  readonly granted: number;
  readonly limit: number;
  readonly used: number;
  readonly reset: number;
}

export type { RateLeaseAnswer as LeaseAnswer };
export { chargeLate, chargeRate, getRate, leaseRate, setRateCaps };
