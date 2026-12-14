// The credential aspect's routes (account-domain.md, "The contract": credential). The composing
// aspect's dispatch forwards /verify, /sessions and /tokens here. Raw credentials are taken only by
// /verify, /sessions (sign-in) and /sessions/current (the session's own token ends it); every
// other route takes a seal.

import type { Meter, Resource } from "../accounts/ratelimit";
import type * as Account from "../account/account";
import * as AccountOps from "../account/account-ops";
import { HttpError } from "../util/http-error";
import type { Routing } from "../util/routing";
import { isPathEnd, nextPathSegment } from "../util/routing";
import * as Credential from "./credential";
import * as CredentialOps from "./credential-ops";
import * as CredentialSql from "./credential-sql";

const NOT_FOUND = (): HttpError =>
  new HttpError({ status: 404, type: "not_found", message: "Not found" });
const METHOD_NOT_ALLOWED = (): HttpError =>
  new HttpError({
    status: 405,
    type: "method_not_allowed",
    message: "Method not allowed",
  });
const INVALID = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

const json = AccountOps.jsonResponse;
const bodyOf = AccountOps.readJson;

const RESOURCES: readonly Resource[] = ["core", "graphql", "web"];

function parseMeter(v: unknown): Meter | null {
  if (v === null || v === undefined) return null;
  if (typeof v !== "object") throw INVALID("meter");
  const m = v as Record<string, unknown>;
  const resource = m["resource"];
  const cost = m["cost"];
  if (
    typeof resource !== "string" ||
    !RESOURCES.includes(resource as Resource) ||
    typeof cost !== "number" ||
    !Number.isSafeInteger(cost) ||
    cost < 0 ||
    typeof m["write"] !== "boolean" ||
    typeof m["conditional"] !== "boolean"
  )
    throw INVALID("meter");
  return {
    resource: resource as Resource,
    cost,
    write: m["write"],
    conditional: m["conditional"],
  };
}

/** What POST /verify takes beside the bearer. */
interface CredentialVerifyBody {
  readonly aud: readonly string[];
  readonly rid: string;
  readonly meter: Meter | null;
}

function parseVerifyBody(v: unknown): CredentialVerifyBody {
  if (typeof v !== "object" || v === null) throw INVALID("Expected an object");
  const b = v as Record<string, unknown>;
  const aud = b["aud"];
  const rid = b["rid"];
  if (
    !Array.isArray(aud) ||
    !aud.every((a): a is string => typeof a === "string")
  )
    throw INVALID("aud: a list of object names");
  if (typeof rid !== "string" || rid.length === 0 || rid.length > 128)
    throw INVALID("rid: the request's id");
  return { aud, rid, meter: parseMeter(b["meter"]) };
}

const MAX_TOKEN_NAME = 255;
const MAX_TOKEN_REPOSITORIES = 1000;
const MAX_TOKEN_PATTERNS = 100;
const MAX_PATTERN = 255;

function parsePatterns(v: unknown, what: string): readonly string[] | null {
  if (v === null || v === undefined) return null;
  if (
    !Array.isArray(v) ||
    v.length > MAX_TOKEN_PATTERNS ||
    !v.every(
      (p): p is string =>
        typeof p === "string" && p.length > 0 && p.length <= MAX_PATTERN,
    )
  )
    throw INVALID(what + ": at most " + MAX_TOKEN_PATTERNS + " patterns");
  return v;
}

/** A token's definition from a request body; 422 on a bad field. */
function parseTokenBody(v: unknown, now: number): CredentialOps.TokenParams {
  if (typeof v !== "object" || v === null) throw INVALID("Expected an object");
  const b = v as Record<string, unknown>;
  const name = b["name"] ?? "";
  if (typeof name !== "string" || name.length > MAX_TOKEN_NAME)
    throw INVALID("name");
  const full = b["full"] ?? false;
  if (typeof full !== "boolean") throw INVALID("full");
  const permissions = b["permissions"] ?? {};
  if (
    typeof permissions !== "object" ||
    Array.isArray(permissions) ||
    !Object.values(permissions).every((p) => p === "read" || p === "write")
  )
    throw INVALID("permissions: names to read or write");
  const repositories = b["repositories"] ?? "all";
  if (
    repositories !== "all" &&
    (!Array.isArray(repositories) ||
      repositories.length > MAX_TOKEN_REPOSITORIES ||
      !repositories.every(
        (r): r is number =>
          typeof r === "number" && Number.isSafeInteger(r) && r > 0,
      ))
  )
    throw INVALID('repositories: "all" or repository ids');
  const expiresAt = b["expiresAt"] ?? null;
  if (
    expiresAt !== null &&
    (typeof expiresAt !== "number" ||
      !Number.isSafeInteger(expiresAt) ||
      expiresAt <= now ||
      expiresAt > now + Credential.MAX_TOKEN_MS)
  )
    throw INVALID("expiresAt: within a year");
  return {
    kind: "p",
    name,
    full,
    permissions: permissions as Record<string, "read" | "write">,
    repositories,
    refs: parsePatterns(b["refs"], "refs"),
    paths: parsePatterns(b["paths"], "paths"),
    expiresAt,
  };
}

/** A token as a listing shows it: never its hash. */
interface CredentialTokenView {
  readonly tokenId: string;
  readonly name: string;
  readonly full: boolean;
  readonly permissions: Readonly<Record<string, "read" | "write">>;
  readonly repositories: "all" | readonly number[];
  readonly refs: readonly string[] | null;
  readonly paths: readonly string[] | null;
  readonly expiresAt: number | null;
  readonly lastUsedAt: number | null;
  readonly revokedAt: number | null;
  readonly createdAt: number;
}

function tokenView(t: Credential.Val): CredentialTokenView {
  return {
    tokenId: t.tokenId,
    name: t.name,
    full: t.full,
    permissions: t.permissions,
    repositories: t.repositories,
    refs: t.refs,
    paths: t.paths,
    expiresAt: t.expiresAt,
    lastUsedAt: t.lastUsedAt,
    revokedAt: t.revokedAt,
    createdAt: t.createdAt,
  };
}

/**
 * @route POST /verify
 */
async function postCredentialVerify(
  context: Account.Context,
  routing: Routing,
): Promise<Response> {
  const credential = AccountOps.rawCredentialOf(routing.request);
  const body = parseVerifyBody(await bodyOf(routing.request));
  const verified = await CredentialOps.verify(
    { context, claims: undefined },
    { credential, ...body, now: Date.now() },
  );
  return json(verified);
}

/**
 * @route /sessions
 */
async function routeCredentialSessions(
  context: Account.Context,
  routing: Routing,
): Promise<Response> {
  const [segment, path] = nextPathSegment(routing.path);
  if (segment === undefined) {
    if (routing.request.method !== "POST") throw METHOD_NOT_ALLOWED();
    return await postCredentialSessions(context, routing);
  }
  if (!isPathEnd(path)) throw NOT_FOUND();
  switch (segment) {
    case "oidc":
      if (routing.request.method !== "POST") throw METHOD_NOT_ALLOWED();
      return await postCredentialSessionsOidc(context, routing);
    case "current":
      if (routing.request.method !== "DELETE") throw METHOD_NOT_ALLOWED();
      return await deleteCredentialSessionCurrent(context, routing);
    default:
      throw NOT_FOUND();
  }
}

/**
 * Sign in with a full personal token.
 * @route POST /sessions
 */
async function postCredentialSessions(
  context: Account.Context,
  routing: Routing,
): Promise<Response> {
  const credential = AccountOps.rawCredentialOf(routing.request);
  const session = await CredentialOps.signIn(
    { context, claims: undefined },
    credential,
    Date.now(),
  );
  return json(session, 201);
}

/**
 * A session for a person the gateway signed in with a linked identity; `admin`: they just claimed
 * the instance as its first administrator.
 * @route POST /sessions/oidc
 */
async function postCredentialSessionsOidc(
  context: Account.Context,
  routing: Routing,
): Promise<Response> {
  const claims = await AccountOps.claimsOfRequest(
    context.env,
    routing.request,
    context.selfName,
  );
  AccountOps.requireService(claims, "gateway", "sign-in");
  const body = await bodyOf(routing.request);
  const admin =
    typeof body === "object" &&
    body !== null &&
    "admin" in body &&
    body.admin === true;
  if (context.entity.type !== "User")
    throw new HttpError({
      status: 404,
      type: "not_a_person",
      message: "Not a person",
    });
  if (context.entity.revokedAt !== null)
    throw new HttpError({
      status: 403,
      type: "revoked",
      message: "The account is revoked",
    });
  const access: Account.ContextAccess = { context, claims };
  if (admin && !context.entity.siteAdmin) AccountOps.makeSiteAdmin(access);
  return json(await CredentialOps.openSession(access, Date.now()), 201);
}

/**
 * @route DELETE /sessions/current
 */
async function deleteCredentialSessionCurrent(
  context: Account.Context,
  routing: Routing,
): Promise<Response> {
  const credential = AccountOps.rawCredentialOf(routing.request);
  await CredentialOps.endSession({ context, claims: undefined }, credential);
  return new Response(null, { status: 204 });
}

/**
 * @route /tokens
 */
async function routeCredentialTokens(
  context: Account.Context,
  routing: Routing,
): Promise<Response> {
  const [tokenId, path] = nextPathSegment(routing.path);
  if (tokenId === undefined) {
    switch (routing.request.method) {
      case "GET":
        return await getCredentialTokens(context, routing);
      case "POST":
        return await postCredentialTokens(context, routing);
      case "DELETE":
        return await deleteCredentialTokens(context, routing);
      default:
        throw METHOD_NOT_ALLOWED();
    }
  }
  if (!isPathEnd(path)) throw NOT_FOUND();
  if (routing.request.method !== "DELETE") throw METHOD_NOT_ALLOWED();
  return await deleteCredentialToken(context, { ...routing, tokenId });
}

/**
 * A personal token, asked for by the account itself, its person owner or a site administrator;
 * or a token the gateway issues (a new agent's first, a rotation), one live each.
 * @route POST /tokens
 */
async function postCredentialTokens(
  context: Account.Context,
  routing: Routing,
): Promise<Response> {
  const claims = await AccountOps.claimsOfRequest(
    context.env,
    routing.request,
    context.selfName,
  );
  const now = Date.now();
  const params = parseTokenBody(await bodyOf(routing.request), now);
  const access: Account.ContextAccess = { context, claims };
  if (claims?.kind === "service") {
    AccountOps.requireService(claims, "gateway", "issue");
    const minted = await CredentialOps.createToken(access, params, now);
    return json({ token: minted.token, ...tokenView(minted.val) }, 201);
  }
  AccountOps.requireSelfOwnerOrAdmin(context.entity, claims);
  const minted = await CredentialOps.createPersonalToken(access, params, now);
  return json({ token: minted.token, ...tokenView(minted.val) }, 201);
}

/**
 * @route GET /tokens
 */
async function getCredentialTokens(
  context: Account.Context,
  routing: Routing,
): Promise<Response> {
  const claims = await AccountOps.claimsOfRequest(
    context.env,
    routing.request,
    context.selfName,
  );
  AccountOps.requireSelfOwnerOrAdmin(context.entity, claims);
  const page = CredentialSql.list(
    context.sql,
    context.entity.accountId,
    Date.now(),
  );
  return json({ tokens: page.tokens.map(tokenView), more: page.more });
}

/**
 * @route DELETE /tokens/:tokenId
 */
async function deleteCredentialToken(
  context: Account.Context,
  routing: Routing & { readonly tokenId: string },
): Promise<Response> {
  const claims = await AccountOps.claimsOfRequest(
    context.env,
    routing.request,
    context.selfName,
  );
  AccountOps.requireSelfOwnerOrAdmin(context.entity, claims);
  const revoked = CredentialSql.revoke(
    context.sql,
    { accountId: context.entity.accountId, tokenId: routing.tokenId },
    Date.now(),
  );
  if (revoked === undefined)
    throw new HttpError({
      status: 404,
      type: "no_such_token",
      message: "No such live token",
    });
  CredentialOps.scheduleRetentionAfterChange({ context, claims });
  return new Response(null, { status: 204 });
}

/**
 * Every token and session of the account ends; the account itself stays as it is (its revocation is
 * the tree's, step 2).
 * @route DELETE /tokens
 */
async function deleteCredentialTokens(
  context: Account.Context,
  routing: Routing,
): Promise<Response> {
  const claims = await AccountOps.claimsOfRequest(
    context.env,
    routing.request,
    context.selfName,
  );
  if (
    !AccountOps.isSelf(context.entity, claims) &&
    !AccountOps.isSiteAdmin(claims)
  ) {
    AccountOps.requirePrincipal(claims);
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "Not allowed",
    });
  }
  const ended = CredentialSql.revokeAll(
    context.sql,
    context.entity.accountId,
    Date.now(),
  );
  CredentialOps.scheduleRetentionAfterChange({ context, claims });
  return json({ ended: ended.length });
}

export type {
  CredentialTokenView as TokenView,
  CredentialVerifyBody as VerifyBody,
};
export {
  postCredentialVerify as postVerify,
  routeCredentialSessions as routeSessions,
  routeCredentialTokens as routeTokens,
};
