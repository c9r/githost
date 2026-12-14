// The ratelimit aspect's routes (account-domain.md, "The contract": ratelimit).

import type { Resource } from "../accounts/ratelimit";
import type * as Account from "../account/account";
import * as AccountOps from "../account/account-ops";
import { HttpError } from "../util/http-error";
import type { Routing } from "../util/routing";
import { isPathEnd, nextPathSegment } from "../util/routing";
import * as RateLimitOps from "./ratelimit-ops";

const NOT_FOUND = (): HttpError =>
  new HttpError({ status: 404, type: "not_found", message: "Not found" });
const METHOD_NOT_ALLOWED = (): HttpError =>
  new HttpError({
    status: 405,
    type: "method_not_allowed",
    message: "Method not allowed",
  });
const FORBIDDEN = (): HttpError =>
  new HttpError({ status: 403, type: "forbidden", message: "Not allowed" });

/**
 * @route /rate
 */
async function routeRateLimit(
  context: Account.Context,
  routing: Routing,
): Promise<Response> {
  const [segment, path] = nextPathSegment(routing.path);
  if (segment === undefined) {
    switch (routing.request.method) {
      case "GET":
        return await getRateLimit(context, routing);
      case "PUT":
        return await putRateLimit(context, routing);
      default:
        throw METHOD_NOT_ALLOWED();
    }
  }
  if (segment !== "late" || !isPathEnd(path)) throw NOT_FOUND();
  if (routing.request.method !== "POST") throw METHOD_NOT_ALLOWED();
  return await postRateLimitLate(context, routing);
}

/**
 * The account's buckets and caps: a site administrator.
 * @route GET /rate
 */
async function getRateLimit(
  context: Account.Context,
  routing: Routing,
): Promise<Response> {
  const claims = await AccountOps.claimsOfRequest(
    context.env,
    routing.request,
    context.selfName,
  );
  AccountOps.requirePrincipal(claims);
  if (!AccountOps.isSiteAdmin(claims)) throw FORBIDDEN();
  return AccountOps.jsonResponse(
    RateLimitOps.peek({ context, claims }, Date.now()),
  );
}

/**
 * Set or clear the caps: a site administrator, or an agent's person owner (core and graphql, up to
 * the defaults).
 * @route PUT /rate
 */
async function putRateLimit(
  context: Account.Context,
  routing: Routing,
): Promise<Response> {
  const claims = await AccountOps.claimsOfRequest(
    context.env,
    routing.request,
    context.selfName,
  );
  AccountOps.requirePrincipal(claims);
  const admin = AccountOps.isSiteAdmin(claims);
  if (!admin && !AccountOps.isPersonOwner(context.entity, claims))
    throw FORBIDDEN();
  const body = await AccountOps.readJson(routing.request);
  const value =
    typeof body === "object" && body !== null && "rate_limit" in body
      ? body.rate_limit
      : body;
  const caps = RateLimitOps.setCaps({ context, claims }, value, admin);
  return AccountOps.jsonResponse({ rate_limit: caps });
}

const RESOURCES: readonly Resource[] = ["core", "graphql", "web"];

/**
 * A late charge after a conditional request answered 200: the gateway, for the account it verified.
 * @route POST /rate/late
 */
async function postRateLimitLate(
  context: Account.Context,
  routing: Routing,
): Promise<Response> {
  const claims = await AccountOps.claimsOfRequest(
    context.env,
    routing.request,
    context.selfName,
  );
  AccountOps.requireService(claims, "gateway", "rate");
  const body = await AccountOps.readJson(routing.request);
  if (typeof body !== "object" || body === null)
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "Expected an object",
    });
  const b = body as Record<string, unknown>;
  const resource = b["resource"];
  const cost = b["cost"];
  const tokenId = b["tokenId"];
  if (
    typeof resource !== "string" ||
    !RESOURCES.includes(resource as Resource) ||
    typeof cost !== "number" ||
    !Number.isSafeInteger(cost) ||
    cost < 1 ||
    (tokenId !== null && typeof tokenId !== "string")
  )
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "resource, cost and tokenId",
    });
  RateLimitOps.chargeLate(
    { context, claims },
    { resource: resource as Resource, cost, tokenId, now: Date.now() },
  );
  return new Response(null, { status: 204 });
}

export { routeRateLimit as route };
