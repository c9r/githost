// The ratelimit aspect's routes (routes.ts: /rate, /rate/late). Verify charges the account itself
// (credential); these read and set the caps, and take a front's late charge.
import { HttpError } from "@githost/lib/http-error";
import type * as Rate from "@githost/lib/ratelimit";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as RateLimitOps from "./ratelimit-ops.ts";

const RESOURCES: readonly string[] = ["core", "graphql", "web"];

function isResource(value: unknown): value is Rate.Resource {
  return typeof value === "string" && RESOURCES.includes(value);
}

/** A late charge's body: 422 on anything malformed. */
function parseLateCharge(body: unknown): Rate.LateCharge {
  if (!AccountOps.isRecord(body))
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "Expected an object",
    });
  const { tokenId, resource, cost } = body;
  if (tokenId !== null && typeof tokenId !== "string")
    throw new HttpError({ status: 422, type: "invalid", message: "tokenId" });
  if (!isResource(resource))
    throw new HttpError({ status: 422, type: "invalid", message: "resource" });
  if (typeof cost !== "number" || !Number.isSafeInteger(cost) || cost < 0)
    throw new HttpError({ status: 422, type: "invalid", message: "cost" });
  return { tokenId, resource, cost };
}

/** POST /rate/late: a front's charge for this account, once its cost is known. */
async function postLate(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const { caller, context } = access;
  if (
    caller.kind !== "claims" ||
    caller.opened.claims.kind !== "service" ||
    caller.opened.claims.acting.kind !== "for" ||
    caller.opened.claims.acting.id !== context.entity.accountId
  )
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "A late charge is for the account it's sent to",
    });
  const late = parseLateCharge(await AccountOps.readJson(request));
  RateLimitOps.chargeLate(
    context.sql,
    context.entity.accountId,
    late,
    Date.now(),
  );
  return new Response(null, { status: 204 });
}

/** GET /rate: the caps and buckets, to a site administrator. */
async function getRate(access: Account.ContextAccess): Promise<Response> {
  if (!(await AccountOps.isSiteAdmin(access)))
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "Must be a site administrator",
    });
  const { context } = access;
  return AccountOps.json(
    RateLimitOps.view(context.sql, context.entity.accountId, Date.now()),
  );
}

/** PUT /rate: a site administrator sets any cap; an agent's person owner core and graphql. */
async function putRate(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const admin = await AccountOps.isSiteAdmin(access);
  if (!admin && !AccountOps.isPersonOwner(access))
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "An agent's owner or a site administrator sets its caps",
    });
  const change = RateLimitOps.parseCapsChange(
    await AccountOps.readJson(request),
    admin,
  );
  const { context } = access;
  return AccountOps.json(
    RateLimitOps.setCaps(
      context.sql,
      context.entity.accountId,
      change,
      Date.now(),
    ),
  );
}

export { getRate, postLate, putRate };
