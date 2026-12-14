// The account aspect's ops: construction, the profile, and the caller checks every aspect's routes
// share (account-domain.md, "The contract" §1). A check names the claims it accepts and throws
// HttpError otherwise; nothing here trusts a field of the request for who is asking.

import { HttpError } from "../util/http-error";
import type * as Account from "./account";
import * as AccountSql from "./account-sql";
import type { Claims, PrincipalClaims, ServiceClaims } from "./claims-shim";
import { isSeal, openClaims } from "./claims-shim";

/** The bearer a request carries, or undefined. */
function bearerOf(request: Request): string | undefined {
  const header = request.headers.get("Authorization");
  if (header === null || !header.startsWith("Bearer ")) return undefined;
  const bearer = header.slice("Bearer ".length).trim();
  return bearer === "" ? undefined : bearer;
}

/**
 * The caller's claims on a route that takes a seal: undefined with no bearer (anonymous), the opened
 * seal (its `aud` must name `self`), or 401 for anything else. A raw credential is refused here:
 * only the exchange routes take one (rawCredentialOf).
 */
async function claimsOfRequest(
  env: Account.Context["env"],
  request: Request,
  self: string,
): Promise<Claims | undefined> {
  const bearer = bearerOf(request);
  if (bearer === undefined) return undefined;
  if (!isSeal(bearer))
    throw new HttpError({
      status: 401,
      type: "bad_credentials",
      message: "Bad credentials",
    });
  return await openClaims(env, bearer, self);
}

/** The raw credential an exchange route takes (verify, sign-in): 401 when there is none, or it's a seal. */
function rawCredentialOf(request: Request): string {
  const bearer = bearerOf(request);
  if (bearer === undefined || isSeal(bearer))
    throw new HttpError({
      status: 401,
      type: "bad_credentials",
      message: "Bad credentials",
    });
  return bearer;
}

const UNAUTHORIZED = (): HttpError =>
  new HttpError({
    status: 401,
    type: "unauthorized",
    message: "Requires authentication",
  });
const FORBIDDEN = (): HttpError =>
  new HttpError({ status: 403, type: "forbidden", message: "Not allowed" });

/** A principal's claims, or 401. */
function requirePrincipal(claims: Claims | undefined): PrincipalClaims {
  if (claims === undefined) throw UNAUTHORIZED();
  if (
    claims.kind !== "user" &&
    claims.kind !== "agent" &&
    claims.kind !== "connector"
  )
    throw FORBIDDEN();
  return claims;
}

/** Service claims from `from` for `purpose`, or 403. */
function requireService(
  claims: Claims | undefined,
  from: string,
  purpose: string,
): ServiceClaims {
  if (claims === undefined) throw UNAUTHORIZED();
  if (
    claims.kind !== "service" ||
    claims.from !== from ||
    claims.purpose !== purpose
  )
    throw FORBIDDEN();
  return claims;
}

/** Is the caller this account itself? */
function isSelf(entity: Account.Val, claims: Claims | undefined): boolean {
  return (
    claims !== undefined &&
    (claims.kind === "user" || claims.kind === "agent") &&
    claims.id === entity.accountId
  );
}

/** Is the caller a site administrator (true only on a session or full token, per the seal's rule)? */
function isSiteAdmin(claims: Claims | undefined): boolean {
  return claims !== undefined && claims.kind === "user" && claims.siteAdmin;
}

/** Is the caller this agent's owner, a person? (An org owner's check is the org's, step 3.) */
function isPersonOwner(
  entity: Account.Val,
  claims: Claims | undefined,
): boolean {
  return (
    claims !== undefined &&
    claims.kind === "user" &&
    entity.type === "Bot" &&
    entity.ownerId !== null &&
    claims.id === entity.ownerId
  );
}

/** Self, its person owner, or a site administrator; 401 or 403 otherwise. */
function requireSelfOwnerOrAdmin(
  entity: Account.Val,
  claims: Claims | undefined,
): PrincipalClaims {
  const principal = requirePrincipal(claims);
  if (
    !isSelf(entity, claims) &&
    !isPersonOwner(entity, claims) &&
    !isSiteAdmin(claims)
  )
    throw FORBIDDEN();
  return principal;
}

/** The account as anyone may see it. */
function publicView(entity: Account.Val): Account.PublicView {
  return {
    accountId: entity.accountId,
    login: entity.login,
    type: entity.type,
    name: entity.name,
    bio: entity.bio,
    createdAt: entity.createdAt,
    retiredAt: entity.retiredAt,
  };
}

/** The fields a person sets on their own profile. */
interface AccountProfileChange {
  readonly name?: string | undefined;
  readonly bio?: string | undefined;
}

const MAX_NAME = 255;
const MAX_BIO = 160;

/** Validate a profile change; 422 on a bad field. */
function parseProfileChange(body: unknown): AccountProfileChange {
  if (typeof body !== "object" || body === null)
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "Expected an object",
    });
  const change: { name?: string; bio?: string } = {};
  if ("name" in body && body.name !== undefined) {
    if (typeof body.name !== "string" || body.name.length > MAX_NAME)
      throw new HttpError({
        status: 422,
        type: "invalid",
        message: "name: a string of at most " + MAX_NAME,
      });
    change.name = body.name;
  }
  if ("bio" in body && body.bio !== undefined) {
    if (typeof body.bio !== "string" || body.bio.length > MAX_BIO)
      throw new HttpError({
        status: 422,
        type: "invalid",
        message: "bio: a string of at most " + MAX_BIO,
      });
    change.bio = body.bio;
  }
  return change;
}

/** Change the caller's own profile. */
function setProfile(
  access: Account.ContextAccess,
  change: AccountProfileChange,
): Account.Val {
  const { context } = access;
  context.entity = AccountSql.update(context.sql, {
    accountId: context.entity.accountId,
    ...(change.name === undefined ? {} : { name: change.name }),
    ...(change.bio === undefined ? {} : { bio: change.bio }),
  });
  return context.entity;
}

const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const TYPES: readonly Account.Type[] = ["User", "Organization", "Bot"];

/** A construction body as a Def; 422 on anything malformed. */
function parseDef(body: unknown): Account.Def {
  const invalid = (message: string) =>
    new HttpError({ status: 422, type: "invalid", message });
  if (typeof body !== "object" || body === null)
    throw invalid("Expected an object");
  const b = body as Record<string, unknown>;
  const accountId = b["accountId"];
  const login = b["login"];
  const type = b["type"];
  const ownerId = b["ownerId"];
  const baseRole = b["baseRole"];
  if (
    typeof accountId !== "number" ||
    !Number.isSafeInteger(accountId) ||
    accountId < 1
  )
    throw invalid("accountId: a positive integer");
  if (typeof login !== "string" || !LOGIN.test(login)) throw invalid("login");
  if (typeof type !== "string" || !TYPES.includes(type as Account.Type))
    throw invalid("type");
  const accountType = type as Account.Type;
  if (accountType === "Bot") {
    // An agent always has its owner's id (plat-d1: no login fallback survives the flip).
    if (
      typeof ownerId !== "number" ||
      !Number.isSafeInteger(ownerId) ||
      ownerId < 1
    )
      throw invalid("ownerId: an agent's owner, by id");
  } else if (ownerId !== null && ownerId !== undefined)
    throw invalid("ownerId: agents only");
  if (
    baseRole !== null &&
    baseRole !== undefined &&
    (accountType !== "Organization" || typeof baseRole !== "string")
  )
    throw invalid("baseRole: organizations only");
  const name = b["name"];
  if (
    name !== undefined &&
    (typeof name !== "string" || name.length > MAX_NAME)
  )
    throw invalid("name");
  return {
    accountId,
    login,
    type: accountType,
    name: typeof name === "string" ? name : "",
    siteAdmin: false,
    baseRole: typeof baseRole === "string" ? baseRole : null,
    ownerId: accountType === "Bot" ? (ownerId as number) : null,
  };
}

/** Make the account a site administrator (the instance's first, claimed at sign-in). */
function makeSiteAdmin(access: Account.ContextAccess): Account.Val {
  const { context } = access;
  context.entity = AccountSql.update(context.sql, {
    accountId: context.entity.accountId,
    siteAdmin: true,
  });
  return context.entity;
}

/** A JSON response. */
function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** A request's JSON body, as unknown; 400 when it doesn't parse. */
async function readJson(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    throw new HttpError({
      status: 400,
      type: "bad_json",
      message: "The body isn't JSON",
    });
  }
}

export type { AccountProfileChange as ProfileChange };
export {
  bearerOf,
  claimsOfRequest,
  rawCredentialOf,
  requirePrincipal,
  requireService,
  requireSelfOwnerOrAdmin,
  isSelf,
  isSiteAdmin,
  isPersonOwner,
  publicView,
  parseProfileChange,
  parseDef,
  setProfile,
  makeSiteAdmin,
  jsonResponse,
  readJson,
};
