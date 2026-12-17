// The ratelimit aspect's routes (routes.ts: /rate, /rate/charge, /rate/late). Verify charges the
// account itself (credential); a front charges each later request on the seal verify gave
// (/rate/charge), and a conditional one's cost once it's known (/rate/late); these also read and
// set the caps.
import { HttpError } from "@githost/lib/http-error";
import type * as Rate from "@githost/lib/ratelimit";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as AgentsSql from "../agents/agents-sql.ts";
import * as CredentialOps from "../credential/credential-ops.ts";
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

/**
 * POST /rate/charge `{meter}`: a front's charge for a request it serves on a seal it already holds
 * (its seal cache), as verify charges the first: the state to report, refused or not. On the
 * seal's principal, who must be this account; the seal's token is the token charged beside it.
 */
async function postCharge(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const { caller, context } = access;
  const acting =
    caller.kind === "claims" && caller.opened.claims.kind === "service"
      ? caller.opened.claims.acting
      : undefined;
  const principal =
    acting?.kind === "on" &&
    (acting.claims.kind === "user" ||
      acting.claims.kind === "agent" ||
      acting.claims.kind === "connector")
      ? acting.claims
      : undefined;
  if (principal?.id !== context.entity.accountId)
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "A charge is on a seal of the account it's sent to",
    });
  const body = await AccountOps.readJson(request);
  const meter: unknown = AccountOps.isRecord(body) ? body.meter : undefined;
  if (!CredentialOps.isMeter(meter))
    throw new HttpError({ status: 422, type: "invalid", message: "meter" });
  // The credential the seal was made for, by its hash: refused once it no longer stands (revoked,
  // expired, its account ended), so a cached seal outlives none of them.
  const credential: unknown = AccountOps.isRecord(body)
    ? body.credential
    : undefined;
  if (typeof credential !== "string" || !/^[0-9a-f]{64}$/.test(credential))
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "credential: the credential's SHA-256, hex",
    });
  if (!CredentialOps.standsByHash(context, credential, Date.now()))
    throw new HttpError({
      status: 401,
      type: "bad_credentials",
      message: "Bad credentials",
    });
  const state: Rate.State = await RateLimitOps.chargeShared(
    context,
    access.rid,
    {
      accountId: context.entity.accountId,
      meter,
      tokenId: principal.token?.id ?? null,
      now: Date.now(),
    },
  );
  return AccountOps.json(state);
}

/** GET /rate: the caps and buckets, to a site administrator (or S(api, instance-export) for one: isSiteAdminReading). */
async function getRate(access: Account.ContextAccess): Promise<Response> {
  if (!(await AccountOps.isSiteAdminReading(access)))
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

/**
 * PUT /rate: a site administrator sets any cap; an agent's person owner, or an owner of the
 * organization that owns it (its Tenant says, 1), core and graphql, on a full credential
 * (isSiteAdmin already refuses a fine-grained token).
 */
async function putRate(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  AccountOps.requireNotSession(access);
  AccountOps.requireFullCredential(access);
  const admin = await AccountOps.isSiteAdmin(access);
  if (
    !admin &&
    !AccountOps.isPersonOwner(access) &&
    !(await AccountOps.isOrgOwner(access))
  )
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

/**
 * POST /rate/lease `{resource, want}`: auth's own claim for one of this owner's agents (`for` it),
 * from the agent's Account: up to `want` (at most LEASE) of the bucket all the owner's agents share.
 */
async function postLease(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const { caller, context } = access;
  const agentId =
    caller.kind === "claims" &&
    caller.opened.iss === "auth" &&
    caller.opened.claims.kind === "service" &&
    caller.opened.claims.purpose === "lease" &&
    caller.opened.claims.acting.kind === "for"
      ? caller.opened.claims.acting.id
      : undefined;
  if (
    agentId === undefined ||
    AgentsSql.selectOwned(context.sql, agentId) === undefined
  )
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "A lease is for one of this owner's agents",
    });
  const body = await AccountOps.readJson(request);
  const resource = AccountOps.isRecord(body) ? body["resource"] : undefined;
  const want = AccountOps.isRecord(body) ? body["want"] : undefined;
  if (resource !== "core" && resource !== "graphql")
    throw new HttpError({ status: 422, type: "invalid", message: "resource" });
  if (typeof want !== "number" || !Number.isSafeInteger(want) || want < 1)
    throw new HttpError({ status: 422, type: "invalid", message: "want" });
  return AccountOps.json(
    RateLimitOps.lease(context, resource, want, Date.now()),
  );
}

export { getRate, postCharge, postLate, postLease, putRate };
