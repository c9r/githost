// The ratelimit aspect's service scope: POST /service/rate/charge, for a front that holds no
// Account binding (git). It charges a request git serves on a seal it cached to that seal's
// account, as api and mcp charge theirs at the Account directly (POST /rate/charge): main charged
// every git request, so the limits and an owner's caps hold however warm git's seal cache is, and
// a revoked or expired credential stops on its next request. The claim git sent (S(git, rate) on
// the seal) is what the Account's own route accepts, so it's passed on as it came: auth adds no
// authority of its own. One subrequest: the Account's POST /rate/charge.
import { HttpError } from "@githost/lib/http-error";
import type { Env } from "../cloudflare.ts";
import { bearerOf, type Caller } from "../route-guard.ts";
import * as AccountOps from "../account/account-ops.ts";
import { chargeRate } from "./ratelimit-client.ts";

/** The account whose seal the service claim acts on: 403 for any other claim. */
function sealAccountOf(caller: Caller): number {
  const acting =
    caller.kind === "claims" && caller.opened.claims.kind === "service"
      ? caller.opened.claims.acting
      : undefined;
  if (
    acting?.kind === "on" &&
    (acting.claims.kind === "user" ||
      acting.claims.kind === "agent" ||
      acting.claims.kind === "connector")
  )
    return acting.claims.id;
  throw new HttpError({
    status: 403,
    type: "forbidden",
    message: "A charge is on a principal's seal",
  });
}

/** `POST /service/rate/charge {meter, credential}`: the rate state, from the seal's Account. */
async function postServiceCharge(
  env: Env,
  request: Request,
  caller: Caller,
): Promise<Response> {
  const accountId = sealAccountOf(caller);
  const token = bearerOf(request);
  if (token === undefined)
    throw new HttpError({
      status: 401,
      type: "unauthenticated",
      message: "no claim",
    });
  const body = await AccountOps.readJson(request);
  const meter: unknown = AccountOps.isRecord(body) ? body.meter : undefined;
  const credential: unknown = AccountOps.isRecord(body)
    ? body.credential
    : undefined;
  if (typeof credential !== "string")
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "credential",
    });
  const state = await chargeRate(
    { AccountDomain: env.AccountDomain, token },
    { accountId },
    meter as Parameters<typeof chargeRate>[2],
    credential,
  );
  return AccountOps.json(state);
}

export { postServiceCharge };
