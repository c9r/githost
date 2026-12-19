// The credential aspect's ops (design/account.md, "Verify"): verify, the one place a principal seal is
// minted, and sealRunner, the one place a runner's is; tokens; and web sessions. A raw credential is
// hashed and found by its hash: its text is never stored. Every refusal of a credential is the same
// 401, so none says more than another, but for one: a token an ended agent really held is told that
// the agent was revoked or retired, and when (Credential.endedAgent).
//
// Interleaving: hashing and signing are the awaits. After the hash, the account row is read again
// (refreshEntity) and the token row read fresh, so a revocation that landed meanwhile decides; the
// charge and the touch are written in the synchronous stretch that follows. The seal is signed
// last, from values already read.
import {
  CLAIMS_MS,
  ISSUER_NAMES,
  MAX_GRANT_REPOS,
  MAX_SEAL_AUD,
  MAX_TOKEN_NAME,
  TOKEN_SCOPES,
  type Credential as ClaimsCredential,
  type IssuerName,
  type Principal,
} from "@githost/lib/claims";
import { importSigningKey, signClaims } from "@githost/lib/claims-sign";
import * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import { MAX_CREDENTIAL_LENGTH } from "@githost/lib/shed";
import * as AuditActs from "../audit/audit-acts.ts";
import { HttpError } from "@githost/lib/http-error";
import * as QueueSql from "@githost/lib/queue-sql";
import * as Queue from "@githost/lib/queue";
import type * as Rate from "@githost/lib/ratelimit";
import type * as Account from "../account/account.ts";
import * as AgentsOps from "../agents/agents-ops.ts";
import * as Agents from "../agents/agents.ts";
import * as AgentsSql from "../agents/agents-sql.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as CapsOps from "../caps/caps-ops.ts";
import * as AccountSql from "../account/account-sql.ts";
import * as ConnectorOps from "../connector/connector-ops.ts";
import * as ConnectorSql from "../connector/connector-sql.ts";
import * as Machine from "../machine/machine.ts";
import * as RateLimitOps from "../ratelimit/ratelimit-ops.ts";
import * as Session from "../session/session.ts";
import * as SessionSql from "../session/session-sql.ts";
import * as StopOps from "../stop/stop-ops.ts";
import * as Credential from "./credential.ts";
import * as CredentialSql from "./credential-sql.ts";
import * as EndingOps from "./ending-ops.ts";

const badCredentials = (): HttpError =>
  new HttpError({ status: 401, ...Credential.BAD_CREDENTIALS });

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

/** Read the account row again after an await: what landed meanwhile decides. */
function refreshEntity(context: Account.Context): Account.Val {
  const entity = AccountSql.select(context.sql);
  if (entity === undefined)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not Found",
    });
  context.entity = entity;
  return entity;
}

/**
 * The live stored token a raw credential is, in this account: its tail must name this account,
 * its kind be one this aspect stores, and its row be live; anything else is the one 401. An ended
 * agent's own token says the agent ended.
 */
async function liveToken(
  context: Account.Context,
  credential: string,
  now: number,
): Promise<Credential.Val> {
  const parsed = Credential.verifiable(credential);
  if (
    parsed === null ||
    parsed.accountId !== context.entity.accountId ||
    (parsed.kind !== "p" && parsed.kind !== "s")
  )
    throw badCredentials();
  const hash = await Credential.hash(credential);
  const entity = refreshEntity(context);
  if (entity.type === "Organization") throw badCredentials();
  const token = CredentialSql.selectByHash(context.sql, hash);
  if (
    token === undefined ||
    token.accountId !== entity.accountId ||
    token.kind !== parsed.kind
  )
    throw badCredentials();
  if (entity.revokedAt !== null || entity.retiredAt !== null)
    throw entity.type === "Bot"
      ? Credential.endedAgent(entity)
      : badCredentials();
  if (!Credential.isLive(token, now)) throw badCredentials();
  return token;
}

/** A fine-grained token's narrowing; null for a session or a full token. */
function limitsOf(token: Credential.Val): Credential.Limits | null {
  if (token.kind === "s" || token.full) return null;
  return {
    permissions: token.permissions,
    repositories: token.repositories,
    refs: token.refs,
    paths: token.paths,
  };
}

/**
 * Whether its own person made it in a session they signed in to: not with another token, a connector, or an
 * agent's session, and not for them by an agent or a service. What Repo's keys ask of a token that gives
 * keys: a person chose to make a token that may, and an agent can't make one.
 */
const madeSignedIn = (
  token: Credential.Val,
): { readonly madeSignedIn?: true } =>
  token.madeBy === token.accountId && token.madeWith === "signed-in"
    ? { madeSignedIn: true }
    : {};

/**
 * The name a person's acts through `token` are shown with, "mona via agent-programs" (githost#112):
 * none for gh's device flow (their own hands), nor for an agent's, which acts as itself, nor for one
 * with no app id: it was named before names were shown, when its person expected only they'd read it.
 */
const viaOf = (
  context: Account.Context,
  token: Credential.Val,
): { via: string; viaApp: number } | Record<string, never> =>
  context.entity.type === "User" &&
  !token.ownHands &&
  token.name !== "" &&
  token.appId !== null
    ? { via: token.name, viaApp: token.appId }
    : {};

/**
 * What a stored token's seal says was presented: a session a token opened counts as that token, and
 * ends no later than it (openSession), so its own end stands for a token whose row is gone. Its name
 * rides as `via` for a person's (viaOf).
 */
function credentialOf(
  context: Account.Context,
  token: Credential.Val,
): ClaimsCredential {
  if (token.kind !== "s")
    return {
      kind: "token",
      id: token.tokenId,
      expiresAt: token.expiresAt,
      ...madeSignedIn(token),
      ...viaOf(context, token),
    };
  if (token.openedBy === null) return { kind: "signed-in" };
  const opener = CredentialSql.select(context.sql, {
    accountId: token.accountId,
    tokenId: token.openedBy,
  });
  return {
    kind: "token",
    id: token.openedBy,
    expiresAt: opener === undefined ? token.expiresAt : opener.expiresAt,
    ...(opener === undefined ? {} : madeSignedIn(opener)),
    opened: true,
    ...(opener === undefined ? {} : viaOf(context, opener)),
  };
}

/**
 * When a token the caller gives must end by: with the token they're on, so one that's leaked leaves
 * none in an agent's hands past its own end. null for no bound: a person signed in, a token that
 * never ends, an agent in a session githost started (it holds no lasting token), or auth itself.
 */
function endGivenBy(access: Account.ContextAccess): number | null {
  const credential = AccountOps.principalOf(access)?.credential;
  return credential?.kind === "token" ? credential.expiresAt : null;
}

/**
 * The session an agent's own token acts in, for the record of what it does: the one running on a
 * person's own machine, which githost's plugin began on this token (a runner's session has a token
 * of its own, which names it). One indexed read; null for a person, and when none is running.
 */
function machineSessionOf(
  context: Account.Context,
  entity: Account.Val,
): string | null {
  if (entity.type !== "Bot") return null;
  const live = SessionSql.selectLive(context.sql, entity.accountId);
  return live !== undefined &&
    live.state === "running" &&
    Machine.onMachine(live.runner)
    ? live.id
    : null;
}

/** The principal a token's seal names: who, and the token's own ceiling. Never authority. */
function principalOf(
  context: Account.Context,
  entity: Account.Val,
  token: Credential.Val,
  grantVersion: number | null,
  chain: readonly number[],
): Principal {
  const limits = limitsOf(token);
  return {
    kind: entity.type === "Bot" ? "agent" : "user",
    id: entity.accountId,
    login: entity.login,
    owner: entity.ownerId,
    // An agent's chain, creator first (its AgentTree row); a person names none.
    chain,
    // An agent's grant version (its AgentGrant row's); null for a person.
    grantVersion,
    token:
      limits === null
        ? null
        : {
            id: token.tokenId,
            scopes: limits.permissions,
            repos: limits.repositories,
            refs: limits.refs,
            paths: limits.paths,
            expiresAt: token.expiresAt,
            agentsOrg: token.agentsOrg,
          },
    credential: credentialOf(context, token),
    session: machineSessionOf(context, entity),
  };
}

function isIssuerName(value: unknown): value is IssuerName {
  return ISSUER_NAMES.some((name) => name === value);
}

function isMeter(value: unknown): value is Rate.Meter {
  if (!AccountOps.isRecord(value)) return false;
  const { resource, cost, write, conditional } = value;
  return (
    (resource === "core" || resource === "graphql" || resource === "web") &&
    typeof cost === "number" &&
    Number.isSafeInteger(cost) &&
    cost >= 0 &&
    typeof write === "boolean" &&
    typeof conditional === "boolean"
  );
}

/** POST /verify's body: 422 on anything malformed (the caller's error, never a 401). */
function parseVerifyBody(body: unknown): Credential.VerifyBody {
  if (!AccountOps.isRecord(body)) throw invalid("Expected an object");
  const { aud, rid, meter, page } = body;
  if (
    !Array.isArray(aud) ||
    aud.length === 0 ||
    aud.length > MAX_SEAL_AUD ||
    new Set(aud).size !== aud.length ||
    !aud.every(isIssuerName)
  )
    throw invalid("aud: 1 to " + MAX_SEAL_AUD + " Workers, each once");
  if (typeof rid !== "string" || rid.length === 0 || rid.length > 128)
    throw invalid("rid: the request's id");
  if (meter !== null && !isMeter(meter)) throw invalid("meter");
  if (page !== undefined && page !== true)
    throw invalid("page: true or absent");
  return { aud, rid, meter, ...(page === true ? { page } : {}) };
}

/** POST /service/credentials/verify's body: a front's, with the raw credential in it. */
function parseServiceVerifyBody(body: unknown): Credential.ServiceVerifyBody {
  if (!AccountOps.isRecord(body)) throw invalid("Expected an object");
  const { credential } = body;
  if (
    typeof credential !== "string" ||
    credential.length === 0 ||
    credential.length > MAX_CREDENTIAL_LENGTH
  )
    throw invalid("credential: the raw token");
  return { ...parseVerifyBody(body), credential };
}

/** POST /verify/front's body: the front's, and `via`, the front auth's service scope verified for. */
function parseFrontVerifyBody(body: unknown): Credential.FrontVerifyBody {
  const parsed = parseServiceVerifyBody(body);
  const via: unknown = AccountOps.isRecord(body) ? body["via"] : undefined;
  if (!isIssuerName(via)) throw invalid("via: the front verified for");
  return { ...parsed, via };
}

/**
 * What verify is asked: the raw credential, the front it's verified for, the Workers the seal is
 * for, the request's id and meter.
 */
interface CredentialVerifyParams extends Credential.VerifyBody {
  /** The front auth verifies for (POST /verify/front), or undefined at the raw /verify. */
  readonly via?: IssuerName | undefined;
  readonly credential: string;
  readonly now: number;
}

/**
 * Verify a raw credential, charge its request, and mint its seal. A refused charge answers with no
 * seal and the state to report. The seal's expiry is this object's clock plus lib's CLAIMS_MS: no
 * caller supplies a time that reaches it.
 */
async function verify(
  context: Account.Context,
  params: CredentialVerifyParams,
): Promise<Credential.Verified> {
  if (Credential.verifiable(params.credential)?.kind === "u")
    return await verifyConnector(context, params);
  if (Credential.verifiable(params.credential)?.kind === "a")
    return await verifySessionToken(context, params);
  if (Credential.verifiable(params.credential)?.kind === "w")
    return await verifyBrowser(context, params);
  const token = await liveToken(context, params.credential, params.now);
  const entity = context.entity;
  // Before anything is charged: a backup's token asked for by anyone but api is refused.
  const aud = audienceOf(token, params);
  // Before anything is charged: an agent whose grant has expired is refused, never sealed.
  const grantVersion = AgentsOps.sealGrantVersion(context, params.now);
  const chain =
    entity.type === "Bot"
      ? (AgentsSql.selectTree(context.sql, entity.accountId)?.chain ?? [])
      : [];
  // A person's own web session slides: in use, its end moves to SESSION_MS from now, once a day,
  // and never past SESSION_MAX_MS from its sign-in.
  const slidTo =
    token.kind === "s" && token.openedBy === null && token.expiresAt !== null
      ? Math.min(
          params.now + Credential.SESSION_MS,
          token.createdAt + Credential.SESSION_MAX_MS,
        )
      : undefined;
  if (
    slidTo !== undefined &&
    token.expiresAt !== null &&
    slidTo - token.expiresAt > Credential.SLIDE_MS
  )
    CredentialSql.slide(context.sql, token, params.now, slidTo);
  else if (
    token.lastUsedAt === null ||
    params.now - token.lastUsedAt > Credential.TOUCH_MS
  )
    CredentialSql.touch(context.sql, token, params.now);
  const rate =
    params.meter === null
      ? null
      : await RateLimitOps.chargeShared(context, params.rid, {
          accountId: entity.accountId,
          meter: params.meter,
          tokenId: token.kind === "s" ? null : token.tokenId,
          now: params.now,
        });
  const answer = {
    principal: {
      accountId: entity.accountId,
      login: entity.login,
      type: entity.type,
      ownerId: entity.ownerId,
    },
    kind: token.kind,
    limits: limitsOf(token),
    scopes: null,
    expiresAt: token.expiresAt,
    rate,
    viewer:
      token.kind === "s"
        ? { siteAdmin: entity.siteAdmin, signedIn: token.openedBy === null }
        : null,
  };
  if (rate !== null && rate.refused !== null) return { seal: null, ...answer };
  const seal = await signPrincipal(
    context,
    principalOf(context, entity, token, grantVersion, chain),
    { ...params, aud },
    token.expiresAt,
  );
  return { seal, ...answer };
}

/**
 * Who a token's seal is addressed to: as asked, but an `instance_export` token's only to api, where
 * exportReader takes it, and to auth, which api's charge of a cached seal presents it at. So mcp,
 * git, repo and the rest never take it (rev-auth). A front other than api asking is the one 401.
 */
function audienceOf(
  token: Credential.Val,
  params: CredentialVerifyParams,
): readonly IssuerName[] {
  if (!isInstanceExport(token.permissions)) return params.aud;
  if (
    (params.via !== undefined && params.via !== "api") ||
    !params.aud.includes("api")
  )
    throw badCredentials();
  return params.aud.filter((aud) => aud === "api" || aud === "auth");
}

/**
 * A principal seal for `principal`, addressed as verify was asked, expiring CLAIMS_MS from now or
 * when its token does, whichever is first: an expired token's seal stops with it, as main's check
 * at every request did. A stopped agent's says so, whichever of its tokens was presented.
 */
async function signPrincipal(
  context: Account.Context,
  principal: Principal,
  params: CredentialVerifyParams,
  tokenExpiresAt: number | null,
): Promise<string> {
  const key = await importSigningKey(context.env.PRINCIPAL_KEYS, {
    iss: "auth",
    ring: "principal",
  });
  // After the await: the stop as it stands when this is signed.
  const stopped = StopOps.factOf(context);
  return await signClaims(
    key,
    {
      sub: stopped === null ? principal : { ...principal, stopped },
      aud: params.aud,
      exp: Math.min(
        params.now + CLAIMS_MS,
        tokenExpiresAt ?? Number.MAX_SAFE_INTEGER,
      ),
      rid: params.rid,
    },
    params.now,
  );
}

/**
 * Verify an agent's session token (kind `a`): its hash a SessionToken row of this agent's, not
 * expired, standing for a session that isn't ended (stopping still verifies, so the runner can push
 * the work home; a retired agent's only within the last hour). Its seal names the session, and no
 * token limits: the agent's grant narrows it. Its requests charge the account's buckets.
 */
async function verifySessionToken(
  context: Account.Context,
  params: CredentialVerifyParams,
): Promise<Credential.Verified> {
  const parsed = Credential.verifiable(params.credential);
  if (
    parsed === null ||
    parsed.kind !== "a" ||
    parsed.accountId !== context.entity.accountId
  )
    throw badCredentials();
  const hash = await Credential.hash(params.credential);
  const entity = refreshEntity(context);
  const token = CredentialSql.selectSessionToken(context.sql, hash);
  if (
    entity.type !== "Bot" ||
    token === undefined ||
    token.accountId !== entity.accountId ||
    token.expiresAt <= params.now
  )
    throw badCredentials();
  const session = SessionSql.select(context.sql, {
    accountId: entity.accountId,
    id: token.session,
  });
  if (!Session.mayHoldToken(entity, session, params.now))
    throw badCredentials();
  const grantVersion = AgentsOps.sealGrantVersion(context, params.now);
  const chain =
    AgentsSql.selectTree(context.sql, entity.accountId)?.chain ?? [];
  const rate =
    params.meter === null
      ? null
      : await RateLimitOps.chargeShared(context, params.rid, {
          accountId: entity.accountId,
          meter: params.meter,
          tokenId: null,
          now: params.now,
        });
  const answer = {
    principal: {
      accountId: entity.accountId,
      login: entity.login,
      type: entity.type,
      ownerId: entity.ownerId,
    },
    kind: "a" as const,
    limits: null,
    scopes: null,
    expiresAt: token.expiresAt,
    rate,
    viewer: null,
  };
  if (rate !== null && rate.refused !== null) return { seal: null, ...answer };
  const seal = await signPrincipal(
    context,
    {
      kind: "agent",
      id: entity.accountId,
      login: entity.login,
      owner: entity.ownerId,
      chain,
      grantVersion,
      token: null,
      credential: { kind: "session" },
      session: token.session,
    },
    params,
    token.expiresAt,
  );
  return { seal, ...answer };
}

// ---- An agent's session in its browser (docs/api/runners.md)

/** A browser sign-in code lives this long, and is used once. */
const BROWSER_CODE_MS = 60_000;
/** A browser session lasts at most this long; it ends sooner with its session (Session.mayBrowse). */
const BROWSER_SESSION_MS = 12 * 3_600_000;
/** `next` is at most this long. */
const MAX_NEXT = 2_048;

/** Whether `text` holds a control character (U+0000 to U+001F, or U+007F). */
function hasControl(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) return true;
  }
  return false;
}

/**
 * Where a browser goes once signed in: a path on this site, so the sign-in can't send it elsewhere.
 * One leading `/`, never `//` (another host) or a backslash (which browsers read as `/`), and no
 * control characters. "/" when absent.
 */
function browserNext(value: unknown): string {
  if (value === undefined || value === null) return "/";
  if (
    typeof value !== "string" ||
    !value.startsWith("/") ||
    value.startsWith("//") ||
    value.includes("\\") ||
    value.length > MAX_NEXT ||
    hasControl(value) ||
    // However a browser resolves it, it stays on this site.
    new URL(value, NEXT_BASE).origin !== NEXT_BASE
  )
    throw invalid("next: a path on this site, starting with one /");
  return value;
}
const NEXT_BASE = "https://githost.invalid";

/**
 * POST /browser/code's body: 422 on anything malformed. A person's code names no session.
 */
function parseBrowserCodeBody(body: unknown): Credential.BrowserCodeBody {
  if (!AccountOps.isRecord(body)) throw invalid("Expected an object");
  const { session, next } = body;
  if (session === undefined) return { session, next: browserNext(next) };
  if (typeof session !== "string" || session === "" || session.length > 128)
    throw invalid("session: the caller's own session");
  return { session, next: browserNext(next) };
}

/** POST /browser/sessions's body: 422 on anything malformed. */
function parseBrowserSignInBody(body: unknown): Credential.BrowserSignInBody {
  if (!AccountOps.isRecord(body)) throw invalid("Expected an object");
  const { code } = body;
  if (
    typeof code !== "string" ||
    code === "" ||
    code.length > MAX_CREDENTIAL_LENGTH
  )
    throw invalid("code: the sign-in code");
  return { code };
}

const notRunning = (): HttpError =>
  new HttpError({
    status: 409,
    type: "session-not-running",
    message: "The session isn't running",
  });

/** A code that's unknown, used, expired, another account's, or whose session has stopped: one answer. */
const codeRefused = (): HttpError =>
  new HttpError({
    status: 401,
    type: "code-refused",
    message:
      "This sign-in code was used, has expired, or its session has stopped",
  });

/**
 * POST /browser/code: a one-time code (60 s) for the caller's own session to sign its browser in
 * with. Only the agent itself, on that session's own token (credential `session`): not a token it
 * was given, not a browser already signed in, not anyone above it. The session must be running.
 * Only the code's hash is kept, beside the session and the page to go on to.
 */
async function mintBrowserCode(
  access: Account.ContextAccess,
  body: Credential.BrowserCodeBody,
  now: number,
): Promise<Credential.BrowserCode> {
  const { context } = access;
  if (body.session === undefined)
    return context.entity.type === "Bot"
      ? await mintAgentCode(access, body.next, now)
      : await mintPersonCode(access, body.next, now);
  const principal = AccountOps.principalOf(access);
  if (
    context.entity.type !== "Bot" ||
    principal === undefined ||
    !AccountOps.isSelf(access) ||
    principal.credential.kind !== "session" ||
    principal.session !== body.session
  )
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message:
        "Only an agent's session token signs a browser in, and only for its own session",
    });
  const accountId = context.entity.accountId;
  const code = Credential.mint("b", accountId);
  const hash = await Credential.hash(code);
  // After the await: the session and the agent as they stand now.
  const entity = refreshEntity(context);
  const session = SessionSql.select(context.sql, {
    accountId,
    id: body.session,
  });
  if (!Session.mayBrowse(entity, session, now)) throw notRunning();
  const expiresAt = now + BROWSER_CODE_MS;
  CredentialSql.insertBrowser(context.sql, "BrowserCode", {
    accountId,
    hash,
    session: body.session,
    next: body.next,
    createdAt: now,
    expiresAt,
    token: null,
    grantVersion: null,
  });
  return { code, expiresAt };
}

/** A person's web sign-in link is refused: one answer for every credential but their own full token. */
const notPersonsToken = (): HttpError =>
  new HttpError({
    status: 403,
    type: "forbidden",
    message:
      "Only a person's own full personal token makes a web sign-in link for them",
  });

/**
 * POST /browser/code with no session: a one-time code (60 s) that signs a browser in as this person,
 * made with their own full personal token, and with nothing else: not a fine-grained token, a
 * connector, a session they signed in to, an agent, or a service or administrator acting for them.
 * The code is bound to that token, kept only as its hash, and refused at its use if the token has
 * ended meanwhile. Its making is in the account's audit log, naming the token, never the code.
 */
async function mintPersonCode(
  access: Account.ContextAccess,
  next: string,
  now: number,
): Promise<Credential.BrowserCode> {
  const { context } = access;
  const principal = AccountOps.principalOf(access);
  // The person's own seal, bare: never a service's claim acting for them.
  const { caller } = access;
  if (
    context.entity.type !== "User" ||
    caller.kind !== "claims" ||
    caller.opened.claims.kind !== "user" ||
    principal === undefined ||
    !AccountOps.isSelf(access) ||
    principal.credential.kind !== "token" ||
    // The token itself: a session it opened, as a link's is, opens no other.
    principal.credential.opened === true ||
    principal.token !== null
  )
    throw notPersonsToken();
  const tokenId = principal.credential.id;
  const accountId = context.entity.accountId;
  const code = Credential.mint("b", accountId);
  const hash = await Credential.hash(code);
  // After the await: the token as it stands now, a full personal one still live.
  const entity = refreshEntity(context);
  const token = CredentialSql.select(context.sql, { accountId, tokenId });
  if (
    entity.revokedAt !== null ||
    token === undefined ||
    token.kind !== "p" ||
    !token.full ||
    !Credential.isLive(token, now)
  )
    throw notPersonsToken();
  const expiresAt = now + BROWSER_CODE_MS;
  AuditActs.byCaller(access, now, () => {
    CredentialSql.insertBrowser(context.sql, "BrowserCode", {
      accountId,
      hash,
      // A person has no agent session: the code names the token that made it.
      session: tokenId,
      next,
      createdAt: now,
      expiresAt,
      // Not an agent's: a person's link ends with its token by the session it opens (openSessionRow).
      token: null,
      grantVersion: null,
    });
    AuditSql.entry(context.sql, {
      what: "sign-in",
      who: null,
      on: { kind: "account", id: accountId },
      before: null,
      after: { token: tokenId, link: "made", expiresAt },
    });
  });
  return { code, expiresAt };
}

/** An agent's own web sign-in link is refused: one answer for every credential but its own token. */
const notAgentsToken = (): HttpError =>
  new HttpError({
    status: 403,
    type: "forbidden",
    message:
      "Only an agent's own token makes a web sign-in link for it: not a session's, a browser's, a person's or a service's",
  });

/**
 * Whether an agent's browser that its own token opened stands, as each page asks and as its code's
 * use does: the agent neither revoked, retired nor stopped (a stop on its own, whatever it did to the
 * version), the token still live (not revoked, rotated or expired), and the agent's grant at the
 * version the code was made under and not expired. Everything is this Account's own rows: no call.
 * Never throws, so a refused code stays taken.
 */
function agentBrowserStands(
  context: Account.Context,
  row: Credential.BrowserVal,
  now: number,
): Credential.Val | undefined {
  const entity = AccountSql.select(context.sql);
  if (
    entity === undefined ||
    entity.type !== "Bot" ||
    entity.revokedAt !== null ||
    entity.retiredAt !== null ||
    row.token === null ||
    StopOps.markOf(context) !== undefined
  )
    return undefined;
  context.entity = entity;
  const token = CredentialSql.select(context.sql, {
    accountId: entity.accountId,
    tokenId: row.token,
  });
  if (
    token === undefined ||
    token.kind !== "p" ||
    !Credential.isLive(token, now)
  )
    return undefined;
  const grant = AgentsSql.selectGrant(context.sql, entity.accountId);
  const grantEnds = grant?.grant?.expiresAt ?? null;
  if (
    grant === undefined ||
    grant.version !== row.grantVersion ||
    (grantEnds !== null && grantEnds <= now)
  )
    return undefined;
  return token;
}

/**
 * POST /browser/code with no session, by an agent: a one-time code (60 s) that signs a browser in as
 * this agent, made with the agent's own token and nothing else: not its session's token (that's the
 * session's own link), a browser it already has, a person's or anyone above it, or a service acting
 * for it. A fine-grained token may: its browser has its limits. The code is bound to that token and
 * the agent's grant version, kept only as its hash, and refused at its use if either has moved. Its
 * making is in the agent's audit log, naming the token, never the code.
 */
async function mintAgentCode(
  access: Account.ContextAccess,
  next: string,
  now: number,
): Promise<Credential.BrowserCode> {
  const { context, caller } = access;
  const principal = AccountOps.principalOf(access);
  // The agent's own seal, bare: never a service's claim acting for it.
  if (
    context.entity.type !== "Bot" ||
    caller.kind !== "claims" ||
    caller.opened.claims.kind !== "agent" ||
    principal === undefined ||
    !AccountOps.isSelf(access) ||
    principal.session !== null ||
    principal.credential.kind !== "token" ||
    // A browser a token opened opens no other.
    principal.credential.opened === true
  )
    throw notAgentsToken();
  const tokenId = principal.credential.id;
  const accountId = context.entity.accountId;
  const code = Credential.mint("b", accountId);
  const hash = await Credential.hash(code);
  // After the await: the agent, its token and its grant as they stand now.
  const grantVersion = AgentsSql.selectGrant(context.sql, accountId)?.version;
  const expiresAt = now + BROWSER_CODE_MS;
  const row: Credential.BrowserVal = {
    accountId,
    hash,
    session: tokenId,
    next,
    createdAt: now,
    expiresAt,
    token: tokenId,
    grantVersion: grantVersion ?? null,
  };
  if (
    grantVersion === undefined ||
    principal.grantVersion !== grantVersion ||
    agentBrowserStands(context, row, now) === undefined
  )
    throw notAgentsToken();
  AuditActs.byCaller(access, now, () => {
    CredentialSql.insertBrowser(context.sql, "BrowserCode", row);
    AuditSql.entry(context.sql, {
      what: "sign-in",
      who: null,
      on: { kind: "account", id: accountId },
      before: null,
      after: { token: tokenId, link: "made", expiresAt },
    });
  });
  return { code, expiresAt };
}

/**
 * An agent's own code, taken in the transaction that took it: a browser session (`ghw_`, pages only)
 * bound to the token and grant version the code was, ending in 12 hours or with the token, whichever
 * is first. Undefined when the agent, the token or the grant has moved since the code was made.
 */
function openAgentBrowser(
  context: Account.Context,
  code: Credential.BrowserVal,
  hash: string,
  now: number,
): { readonly expiresAt: number; readonly tokenId: string } | undefined {
  const token = agentBrowserStands(context, code, now);
  if (token === undefined) return undefined;
  const expiresAt = Math.min(
    now + BROWSER_SESSION_MS,
    token.expiresAt ?? Number.MAX_SAFE_INTEGER,
  );
  CredentialSql.insertBrowser(context.sql, "BrowserSession", {
    accountId: code.accountId,
    hash,
    session: code.session,
    next: null,
    createdAt: now,
    expiresAt,
    token: token.tokenId,
    grantVersion: code.grantVersion,
  });
  return { expiresAt, tokenId: token.tokenId };
}

/**
 * A person's code, taken: a web session opened by the token that made it, ending no later than it,
 * or undefined when that token has ended or isn't a full one any more. Its use is in the audit log
 * beside the link's making, naming the token and the session it opened.
 */
async function openPersonBrowser(
  context: Account.Context,
  code: Credential.BrowserVal,
  now: number,
): Promise<Credential.BrowserOpened | undefined> {
  const accountId = context.entity.accountId;
  const entity = refreshEntity(context);
  const opener = CredentialSql.select(context.sql, {
    accountId,
    tokenId: code.session,
  });
  if (
    entity.revokedAt !== null ||
    opener === undefined ||
    opener.kind !== "p" ||
    !opener.full ||
    !Credential.isLive(opener, now)
  )
    return undefined;
  const { opened, tokenId } = await openSessionRow(context, opener, now, {
    by: { kind: "user", id: accountId, owner: null, chain: [] },
    through: { kind: "token", id: opener.tokenId, session: null },
    login: entity.login,
  });
  AuditActs.act(
    context,
    {
      actor: {
        by: { kind: "user", id: accountId, owner: null, chain: [] },
        through: { kind: "token", id: opener.tokenId, session: null },
        login: entity.login,
      },
      now,
    },
    () =>
      AuditSql.entry(context.sql, {
        what: "sign-in",
        who: null,
        on: { kind: "account", id: accountId },
        before: null,
        after: { token: opener.tokenId, link: "used", session: tokenId },
      }),
  );
  return {
    token: opened.session,
    expiresAt: opened.expiresAt,
    next: code.next ?? "/",
  };
}

/**
 * POST /browser/sessions: auth's sign-in (service `sign-in`) trades a code for a browser session.
 * The code is taken (read and deleted in one statement) and its session checked and the browser
 * session kept, all in one transaction with no await between, so a code signs in one browser once.
 * Refused alike when it's unknown, used, expired, or its session has stopped since it was made.
 */
async function openBrowser(
  context: Account.Context,
  body: Credential.BrowserSignInBody,
  now: number,
): Promise<Credential.BrowserOpened> {
  const accountId = context.entity.accountId;
  const parsed = Credential.parse(body.code);
  if (
    parsed === undefined ||
    parsed.kind !== "b" ||
    parsed.version !== Credential.VERSION ||
    parsed.accountId !== accountId
  )
    throw codeRefused();
  const hash = await Credential.hash(body.code);
  if (context.entity.type === "User") {
    // Taken first, in one statement: a second use, or two at once, finds nothing.
    const code = CredentialSql.takeBrowserCode(context.sql, accountId, hash);
    const opened =
      code === undefined || code.expiresAt <= now
        ? undefined
        : await openPersonBrowser(context, code, now);
    if (opened === undefined) throw codeRefused();
    return opened;
  }
  const token = Credential.mint("w", accountId);
  const tokenHash = await Credential.hash(token);
  // The agent's own token that opened it, for its audit entry: undefined for a session's browser.
  let byToken: string | undefined;
  const opened = context.storage.transactionSync(
    (): Credential.BrowserOpened | undefined => {
      const code = CredentialSql.takeBrowserCode(context.sql, accountId, hash);
      if (code === undefined || code.expiresAt <= now) return undefined;
      if (code.token !== null) {
        const own = openAgentBrowser(context, code, tokenHash, now);
        if (own === undefined) return undefined;
        byToken = own.tokenId;
        return { token, expiresAt: own.expiresAt, next: code.next ?? "/" };
      }
      const session = SessionSql.select(context.sql, {
        accountId,
        id: code.session,
      });
      if (!Session.mayBrowse(refreshEntity(context), session, now))
        return undefined;
      const expiresAt = now + BROWSER_SESSION_MS;
      CredentialSql.insertBrowser(context.sql, "BrowserSession", {
        accountId,
        hash: tokenHash,
        session: code.session,
        next: null,
        createdAt: now,
        expiresAt,
        token: null,
        grantVersion: null,
      });
      return { token, expiresAt, next: code.next ?? "/" };
    },
  );
  // A refused code stays taken: it was used, whatever came of it.
  if (opened === undefined) throw codeRefused();
  if (byToken !== undefined) recordAgentSignIn(context, byToken, now);
  return opened;
}

/** An agent's own link used: in its audit log beside the link's making, naming the token. */
function recordAgentSignIn(
  context: Account.Context,
  tokenId: string,
  now: number,
): void {
  const { entity } = context;
  const chain =
    AgentsSql.selectTree(context.sql, entity.accountId)?.chain ?? [];
  const actor = {
    by: {
      kind: "agent" as const,
      id: entity.accountId,
      owner: entity.ownerId,
      chain,
    },
    through: { kind: "token" as const, id: tokenId, session: null },
    login: entity.login,
  };
  AuditActs.act(context, { actor, now }, () =>
    AuditSql.entry(context.sql, {
      what: "sign-in",
      who: null,
      on: { kind: "account", id: entity.accountId },
      before: null,
      after: { token: tokenId, link: "used", browser: true },
    }),
  );
}

/**
 * Verify an agent's browser session (kind `w`, the page cookie): only for web's pages (`page`,
 * at the raw /verify, never a front's), while its session runs (Session.mayBrowse: this is the live
 * check each page makes, at no call of its own) and within its 12 hours. Its seal is the session
 * token's identity and authority, and its limits: `session` names the session, so whatever outlasts
 * a session is refused it (AccountOps.requireNotSession), and its credential is `browser`.
 */
async function verifyBrowser(
  context: Account.Context,
  params: CredentialVerifyParams,
): Promise<Credential.Verified> {
  const parsed = Credential.verifiable(params.credential);
  if (
    params.page !== true ||
    params.via !== undefined ||
    parsed === null ||
    parsed.kind !== "w" ||
    parsed.accountId !== context.entity.accountId
  )
    throw badCredentials();
  const hash = await Credential.hash(params.credential);
  const entity = refreshEntity(context);
  const row = CredentialSql.selectBrowserSession(
    context.sql,
    entity.accountId,
    hash,
  );
  if (row === undefined || row.expiresAt <= params.now) throw badCredentials();
  if (row.token !== null) return await verifyAgentBrowser(context, params, row);
  const session = SessionSql.select(context.sql, {
    accountId: entity.accountId,
    id: row.session,
  });
  if (!Session.mayBrowse(entity, session, params.now)) throw badCredentials();
  const grantVersion = AgentsOps.sealGrantVersion(context, params.now);
  const chain =
    AgentsSql.selectTree(context.sql, entity.accountId)?.chain ?? [];
  const rate =
    params.meter === null
      ? null
      : await RateLimitOps.chargeShared(context, params.rid, {
          accountId: entity.accountId,
          meter: params.meter,
          tokenId: null,
          now: params.now,
        });
  const answer = {
    principal: {
      accountId: entity.accountId,
      login: entity.login,
      type: entity.type,
      ownerId: entity.ownerId,
    },
    kind: "w" as const,
    limits: null,
    scopes: null,
    expiresAt: row.expiresAt,
    rate,
    viewer: null,
  };
  if (rate !== null && rate.refused !== null) return { seal: null, ...answer };
  const seal = await signPrincipal(
    context,
    {
      kind: "agent",
      id: entity.accountId,
      login: entity.login,
      owner: entity.ownerId,
      chain,
      grantVersion,
      token: null,
      credential: { kind: "browser" },
      session: row.session,
    },
    params,
    row.expiresAt,
  );
  return { seal, ...answer };
}

/**
 * Verify an agent's browser that its own token opened: while that token, the agent and its grant
 * stand as they did (agentBrowserStands, this Account's rows alone, so no call more than any page's
 * one), and within its 12 hours. Its seal is the token's: the agent, with the token's own limits (a
 * fine-grained one narrows its pages as it narrows the API), its credential that token `opened`, as a
 * person's token-opened session is, so every refusal of a session a token opened holds for it, and no
 * session. Its requests charge the token's buckets.
 */
async function verifyAgentBrowser(
  context: Account.Context,
  params: CredentialVerifyParams,
  row: Credential.BrowserVal,
): Promise<Credential.Verified> {
  const token = agentBrowserStands(context, row, params.now);
  if (token === undefined) throw badCredentials();
  const entity = context.entity;
  const grantVersion = row.grantVersion;
  const chain =
    AgentsSql.selectTree(context.sql, entity.accountId)?.chain ?? [];
  const rate =
    params.meter === null
      ? null
      : await RateLimitOps.chargeShared(context, params.rid, {
          accountId: entity.accountId,
          meter: params.meter,
          tokenId: token.tokenId,
          now: params.now,
        });
  const answer = {
    principal: {
      accountId: entity.accountId,
      login: entity.login,
      type: entity.type,
      ownerId: entity.ownerId,
    },
    kind: "w" as const,
    limits: limitsOf(token),
    scopes: null,
    expiresAt: row.expiresAt,
    rate,
    viewer: null,
  };
  if (rate !== null && rate.refused !== null) return { seal: null, ...answer };
  const principal = principalOf(context, entity, token, grantVersion, chain);
  const credential = principal.credential;
  const seal = await signPrincipal(
    context,
    {
      ...principal,
      credential:
        credential.kind === "token"
          ? { ...credential, opened: true }
          : credential,
    },
    params,
    row.expiresAt,
  );
  return { seal, ...answer };
}

/** What a session token is minted for: the agent's session the runner holds, now. */
interface CredentialSessionTokenParams {
  readonly session: string;
  readonly now: number;
}

/**
 * Mint an agent's session token (kind `a`, an hour): the one place one is made. Only its hash is
 * kept, beside the session it stands for; the caller (the session aspect's GET /session/token) has
 * checked the runner holds that session. The text is answered once.
 */
async function mintSessionToken(
  context: Account.Context,
  params: CredentialSessionTokenParams,
): Promise<Credential.SessionTokenMinted> {
  const accountId = context.entity.accountId;
  const token = Credential.mint("a", accountId);
  const hash = await Credential.hash(token);
  const expiresAt = params.now + Session.SESSION_TOKEN_MS;
  CredentialSql.insertSessionToken(context.sql, {
    accountId,
    hash,
    session: params.session,
    createdAt: params.now,
    expiresAt,
  });
  return { token, expiresAt };
}

/**
 * A connector's access token (`ghu_`, mcp's OAuth clients): the person it acts as, while its grant
 * stands (connector-ops.ts standing). Only mcp may verify one, and its seal names mcp among the
 * Workers it is for; it carries the rest of mcp's aud, so repo and auth open it nested in mcp's
 * service claim (lib's openClaims checks the nested seal's aud too). It acts as its person with their own
 * reach, as a session would, but under kind `connector`, so a route can tell. Refusals are the one 401.
 */
async function verifyConnector(
  context: Account.Context,
  params: CredentialVerifyParams,
): Promise<Credential.Verified> {
  const parsed = Credential.verifiable(params.credential);
  if (
    parsed === null ||
    parsed.kind !== "u" ||
    parsed.accountId !== context.entity.accountId ||
    params.via !== "mcp" ||
    !params.aud.includes("mcp")
  )
    throw badCredentials();
  const hash = await Credential.hash(params.credential);
  const entity = refreshEntity(context);
  if (
    entity.type !== "User" ||
    entity.revokedAt !== null ||
    entity.retiredAt !== null
  )
    throw badCredentials();
  const stands = ConnectorOps.standing(
    context,
    hash,
    ConnectorOps.mcpResource(context.env),
    params.now,
  );
  if (stands === undefined) throw badCredentials();
  const rate =
    params.meter === null
      ? null
      : await RateLimitOps.chargeShared(context, params.rid, {
          accountId: entity.accountId,
          meter: params.meter,
          tokenId: "connector:" + stands.grant.id,
          now: params.now,
        });
  const answer = {
    principal: {
      accountId: entity.accountId,
      login: entity.login,
      type: entity.type,
      ownerId: entity.ownerId,
    },
    kind: parsed.kind,
    limits: null,
    scopes: stands.grant.scope.split(" ").filter((s) => s !== ""),
    expiresAt: stands.expiresAt,
    rate,
    viewer: null,
  };
  if (rate !== null && rate.refused !== null) return { seal: null, ...answer };
  const key = await importSigningKey(context.env.PRINCIPAL_KEYS, {
    iss: "auth",
    ring: "principal",
  });
  const seal = await signClaims(
    key,
    {
      sub: {
        kind: "connector",
        id: entity.accountId,
        login: entity.login,
        owner: null,
        chain: [],
        token: null,
        credential: { kind: "connector", app: appLabel(stands.grant) },
        session: null,
        grantVersion: null,
      },
      aud: params.aud,
      exp: params.now + CLAIMS_MS,
      rid: params.rid,
    },
    params.now,
  );
  return { seal, ...answer };
}

/** What each half of an app's label keeps, so the label stays inside a seal's name. */
const LABEL_HALF = 60;

/**
 * The app a connection was approved for, as its seal names it: "Claude (claude.ai)". The name is
 * the app's own choice; the host is where its identity document lives (its client_id), which the
 * approval page showed and another site can't claim, so it comes last whatever the name says.
 */
function appLabel(grant: {
  readonly clientId: string;
  readonly clientName: string;
}): string {
  const clean = grant.clientName
    .replace(/[\s\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]+/gu, " ")
    .trim();
  let name = "";
  for (const ch of clean) {
    if (name.length + ch.length > LABEL_HALF) break;
    name += ch;
  }
  const host = URL.canParse(grant.clientId)
    ? new URL(grant.clientId).host
    : "unknown host";
  // A host is told by its end.
  const shown =
    host.length > LABEL_HALF ? "…" + host.slice(1 - LABEL_HALF) : host;
  return name.trim() === "" ? shown : name.trim() + " (" + shown + ")";
}

/** What a runner's seal names, read from its Runner row (runner-ops.ts), never from the request. */
interface CredentialRunnerSeal {
  /** The registration id: its RunnerQueue's, and the one queue it may take from. */
  readonly runner: string;
  /** The account whose object holds the row: a person or an organization. */
  readonly owner: number;
  readonly rid: string;
  readonly now: number;
}

/**
 * A runner's seal (lib's ClaimsRunner), the one place it is minted: addressed to repo, whose
 * RunnerQueue it calls, and to auth, whose session token and transcript routes it calls, naming its
 * own queue only. Its expiry is this object's clock plus CLAIMS_MS.
 */
async function sealRunner(
  context: Account.Context,
  params: CredentialRunnerSeal,
): Promise<string> {
  const key = await importSigningKey(context.env.PRINCIPAL_KEYS, {
    iss: "auth",
    ring: "principal",
  });
  return await signClaims(
    key,
    {
      sub: {
        kind: "runner",
        runner: params.runner,
        owner: params.owner,
        queues: [params.runner],
      },
      // repo's RunnerQueue, and auth's own session token and transcript routes.
      aud: ["repo", "auth"],
      exp: params.now + CLAIMS_MS,
      rid: params.rid,
    },
    params.now,
  );
}

/** An agent's token's name, at most, in characters: it's shown only where its tokens are listed. */
const MAX_AGENT_TOKEN_NAME = 200;

/**
 * Control characters, half a surrogate pair, line and paragraph breaks, and Unicode's format characters
 * (Cf): the direction marks, and the ones that take no space (U+200B, U+200D, U+2060, U+FEFF, the soft
 * hyphen), which would let "build\u200Bbot" read as "buildbot" and be another name. A zero-width joiner
 * goes with them, so an emoji made of joined ones is refused too.
 */
const UNSHOWN = /[\p{Cc}\p{Cs}\p{Cf}\p{Zl}\p{Zp}]/u;

/** An agent's token's name: what its owner lists it by, never shown on what the agent does. */
function agentTokenName(name: unknown): string {
  if (typeof name !== "string" || name.length > MAX_AGENT_TOKEN_NAME)
    throw invalid(
      "name: at most " + String(MAX_AGENT_TOKEN_NAME) + " characters",
    );
  return name;
}

/**
 * A person's token's name: required, since a person's acts through it are shown with it (githost#112), at
 * most lib's MAX_TOKEN_NAME, which its seal's `via` is bounded by, and with no `/`, so "mona via
 * githost/lead" never reads as an agent's. Nor with a character that can't be seen or that turns the
 * words around it (UNSHOWN): a seal refuses some of them, and the name is shown to others. 422
 * otherwise.
 */
function requireTokenName(name: unknown): string {
  if (typeof name === "string" && name.includes("/"))
    throw invalid(
      "name: no \"/\", so it can't be taken for an agent's name; it's shown on what's done with it",
    );
  if (typeof name === "string" && UNSHOWN.test(name.trim()))
    throw invalid(
      "name: no control characters, line breaks, characters that can't be seen, or marks that change the text's direction",
    );
  if (
    typeof name !== "string" ||
    name.trim() === "" ||
    name.length > MAX_TOKEN_NAME
  )
    throw invalid(
      "name: what the token is for, shown on what's done with it; at most " +
        String(MAX_TOKEN_NAME) +
        " characters",
    );
  return name.trim();
}

/**
 * A full token on a seal, whoever's: one that made the next would outlive its own expiry and
 * revocation, so a person's is made at POST /tokens/full, on their session's own text.
 */
const fullIsMadeInASession = (): HttpError =>
  new HttpError({
    status: 403,
    type: "forbidden",
    message:
      "A full-access token is made only by a person, from their own signed-in session: make a fine-grained one",
  });

/** A token's repositories: "all", or at most lib's MAX_GRANT_REPOS ids, so every token seals. */
function isRepositories(value: unknown): value is "all" | number[] {
  return (
    value === "all" ||
    (Array.isArray(value) &&
      value.length <= MAX_GRANT_REPOS &&
      value.every(
        (r) => typeof r === "number" && Number.isSafeInteger(r) && r > 0,
      ))
  );
}

/** A token's `expires`: the default, a time in the next year, or never (422 otherwise). */
function parseExpiry(value: unknown, now: number): Credential.Expiry {
  if (AccountOps.isRecord(value)) {
    const { kind, at } = value;
    if (kind === "default" || kind === "never") return { kind };
    if (
      kind === "at" &&
      typeof at === "number" &&
      Number.isSafeInteger(at) &&
      at > now &&
      at <= now + Credential.MAX_TOKEN_MS
    )
      return { kind, at };
  }
  throw invalid(
    'expires: {"kind": "default"}, {"kind": "never"}, or {"kind": "at", "at"} within a year',
  );
}

/** What a personal token's `permissions` may name: a repository's, and the instance's (lib's TOKEN_SCOPES). */
const PERSONAL_TOKEN_NAMES: ReadonlySet<string> = new Set(TOKEN_SCOPES);

/** POST /tokens' body, for a token of an account of this `type`: 422 on a bad field. */
function parseTokenBody(
  type: Account.Def["type"],
  body: unknown,
  now: number,
): Credential.TokenCreateBody {
  if (!AccountOps.isRecord(body)) throw invalid("Expected an object");
  const { name, full, permissions, repositories, refs, paths, expires } = body;
  const { agentsOrg } = body;
  const named = type === "User" ? requireTokenName(name) : agentTokenName(name);
  if (typeof full !== "boolean") throw invalid("full");
  const scopes = Agents.readScopes(
    permissions,
    "permissions",
    PERSONAL_TOKEN_NAMES,
  );
  if (typeof scopes === "string") throw invalid(scopes);
  if (!isRepositories(repositories))
    throw invalid(
      'repositories: "all" or at most ' + MAX_GRANT_REPOS + " repository ids",
    );
  const refList = refs === null ? null : Agents.readRefs(refs, "refs");
  if (typeof refList === "string") throw invalid(refList);
  const pathList = paths === null ? null : Agents.readPaths(paths, "paths");
  if (typeof pathList === "string") throw invalid(pathList);
  if (
    agentsOrg !== null &&
    (typeof agentsOrg !== "number" ||
      !Number.isSafeInteger(agentsOrg) ||
      agentsOrg <= 0)
  )
    throw invalid("agentsOrg: null or an organization's account id");
  if (full && agentsOrg !== null)
    throw invalid(
      "agentsOrg: a full-access token manages every organization its person owns",
    );
  return {
    name: named,
    full,
    permissions: scopes,
    repositories,
    refs: refList,
    paths: pathList,
    agentsOrg,
    expires: parseExpiry(expires, now),
  };
}

/** POST /tokens' body from auth itself: 422 on a bad field. */
function parseIssueBody(body: unknown, now: number): Credential.IssueBody {
  const token = parseTokenBody("Bot", body, now);
  const madeWith = AccountOps.isRecord(body) ? body["madeWith"] : undefined;
  switch (madeWith) {
    case null:
    case "signed-in":
    case "token":
    case "session":
    case "connector":
      return { ...token, madeWith };
    default:
      throw invalid("madeWith");
  }
}

/** POST /tokens/full's body: 422 on a bad field. */
function parseFullTokenBody(
  body: unknown,
  now: number,
): Credential.FullTokenBody {
  if (!AccountOps.isRecord(body)) throw invalid("Expected an object");
  return {
    name: requireTokenName(body.name),
    expires: parseExpiry(body.expires, now),
  };
}

/** GET /tokens's answer, for whoever may read it: refused otherwise. */
async function tokensOf(
  access: Account.ContextAccess,
): Promise<Credential.TokenList> {
  AccountOps.requireNotSession(access);
  AccountOps.requireFullCredential(access);
  await AccountOps.requireSelfOwnerOrAdmin(access);
  const { context } = access;
  const page = CredentialSql.list(
    context.sql,
    context.entity.accountId,
    Date.now(),
  );
  return {
    tokens: page.tokens.filter((t) => t.kind === "p").map(viewOf),
    more: page.more,
  };
}

/** A token as its listing shows it: never its hash. */
function viewOf(token: Credential.Val): Credential.View {
  return {
    accountId: token.accountId,
    tokenId: token.tokenId,
    kind: token.kind,
    name: token.name,
    full: token.full,
    permissions: token.permissions,
    repositories: token.repositories,
    refs: token.refs,
    paths: token.paths,
    agentsOrg: token.agentsOrg,
    expiresAt: token.expiresAt,
    lastUsedAt: token.lastUsedAt,
    revokedAt: token.revokedAt,
    createdAt: token.createdAt,
    madeBy: token.madeBy,
    madeWith: token.madeWith,
    ownHands: token.ownHands,
  };
}

/**
 * Who gives a token (null: nobody named), what they presented, and when the token must end by
 * (endGivenBy).
 */
interface CredentialGiver {
  readonly madeBy: number | null;
  readonly madeWith: Credential.MadeWith | null;
  readonly end: number | null;
  /** Who the audit log says made or ended a personal token (AccountOps.actorOf). */
  readonly actor: Audit.Actor;
}

/** The caller as a token's giver; nobody when it's no principal. */
function giverOf(access: Account.ContextAccess): CredentialGiver {
  const principal = AccountOps.principalOf(access);
  return {
    madeBy: principal?.id ?? null,
    madeWith: principal?.credential.kind ?? null,
    end: endGivenBy(access),
    actor: AuditActs.actorOf(access),
  };
}

/** What a new stored token is: its kind and limits, and the token that opened it (a session's). */
interface CredentialMint
  extends
    Omit<Credential.TokenCreateBody, "expires">,
    Omit<CredentialGiver, "end"> {
  /** When it ends, resolved: null never. */
  readonly expiresAt: number | null;
  readonly kind: Credential.StoredKind;
  readonly openedBy: string | null;
  /** gh's device flow's: its person's own hands (Credential.Def's ownHands). */
  readonly ownHands: boolean;
  /** A rotation's: the old token's app id, kept, null too. Undefined: a new one (a session's none). */
  readonly appId?: number | null | undefined;
  /** The act this token is part of (a rotation's, which ends the old one too). Undefined: its own. */
  readonly act?: string | undefined;
}

/** A token as minted: its text, shown once, and its row. */
interface CredentialMinted {
  readonly token: string;
  readonly val: Credential.Val;
}

const revoked = (): HttpError =>
  new HttpError({
    status: 409,
    type: "revoked",
    message: "The account is revoked",
  });

/** A revoked or retired agent minted a token: the words docs/api/accounts.md promises. */
const agentRevoked = (): HttpError =>
  new HttpError({ status: 409, type: "revoked", message: "agent revoked" });

/** A new credential's text and its hash, before anything is stored. */
interface CredentialFresh {
  readonly text: string;
  readonly hash: string;
}

async function fresh(
  context: Account.Context,
  kind: Credential.StoredKind,
): Promise<CredentialFresh> {
  const text = Credential.mint(kind, context.entity.accountId);
  return { text, hash: await Credential.hash(text) };
}

/**
 * Mint a token. An organization holds none (422); a revoked or retired account gets none (409).
 * `standing` runs with the insert, nothing between: it throws when what allowed the mint ended
 * while the token was hashed.
 */
async function mint(
  context: Account.Context,
  params: CredentialMint,
  now: number,
  standing: () => void = () => {},
): Promise<CredentialMinted> {
  const next = await fresh(context, params.kind);
  standing();
  return store(context, params, next, now);
}

/** mint's synchronous half: the account as it stands now, and the row. */
function store(
  context: Account.Context,
  params: CredentialMint,
  { text, hash }: CredentialFresh,
  now: number,
): CredentialMinted {
  const entity = refreshEntity(context);
  if (entity.type === "Organization")
    throw new HttpError({
      status: 422,
      type: "organization",
      message: "An organization holds no tokens",
    });
  if (entity.revokedAt !== null || entity.retiredAt !== null)
    throw entity.type === "Bot" ? agentRevoked() : revoked();
  const { sql } = context;
  if (params.kind === "s")
    CredentialSql.deleteExpiredSessions(sql, entity.accountId, now);
  else {
    const most = CapsOps.capOf(context, "tokens");
    if (CredentialSql.countLive(sql, entity.accountId, now) >= most)
      throw new HttpError({
        status: 422,
        type: "too_many_tokens",
        message:
          "The account holds " +
          String(most) +
          " live personal tokens, as many as one account may on this githost: revoke one first, " +
          "or ask a site administrator to raise the limit",
      });
  }
  // A personal token's making is in the account's audit log, by whoever made it (its trigger).
  const val = AuditActs.act(
    context,
    { actor: params.actor, now, act: params.act },
    () =>
      CredentialSql.insert(sql, {
        accountId: entity.accountId,
        tokenId: crypto.randomUUID(),
        kind: params.kind,
        name: params.name,
        hash,
        full: params.full,
        permissions: params.permissions,
        repositories: params.repositories,
        refs: params.refs,
        paths: params.paths,
        expiresAt: params.expiresAt,
        openedBy: params.openedBy,
        agentsOrg: params.agentsOrg,
        createdAt: now,
        madeBy: params.madeBy,
        madeWith: params.madeWith,
        ownHands: params.ownHands,
        ...(params.appId === undefined ? {} : { appId: params.appId }),
      }),
  );
  if (params.kind === "p") scheduleAfterChange(context);
  return { token: text, val };
}

/**
 * Whether a token's permissions name `instance_export` (program#375): a backup job's, which reads the
 * instance's whole export through api's exportReader and nothing else.
 */
const isInstanceExport = (
  permissions: Credential.Val["permissions"],
): boolean => permissions["instance_export"] !== undefined;

/**
 * An `instance_export` token is a site administrator's own, made by them signed in (not with another
 * token, nor by an agent or for them by anyone), and it reads, holds nothing else and ends: 403 for
 * who may not, 422 for a shape that isn't it. api's exportReader asks auth again at every use whether
 * its person is still an administrator, and takes it only with `madeSignedIn`, so this is the
 * maker's check, not the only one.
 */
function requireInstanceExportMaker(
  context: Account.Context,
  token: Pick<
    Credential.TokenCreateBody,
    "full" | "permissions" | "repositories" | "refs" | "paths" | "agentsOrg"
  >,
  by: Pick<CredentialGiver, "madeBy" | "madeWith">,
  expiresAt: number | null,
): void {
  const entity = refreshEntity(context);
  if (
    entity.type !== "User" ||
    !entity.siteAdmin ||
    by.madeBy !== entity.accountId ||
    by.madeWith !== "signed-in"
  )
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message:
        "instance_export: only a site administrator makes one, for themselves, signed in on Settings › Tokens",
    });
  const names = Object.keys(token.permissions);
  if (
    token.full ||
    names.length !== 1 ||
    token.permissions["instance_export"] !== "read"
  )
    throw invalid(
      'instance_export: {"instance_export": "read"} alone, on a fine-grained token',
    );
  if (
    token.repositories === "all" ||
    token.repositories.length !== 0 ||
    token.refs !== null ||
    token.paths !== null ||
    token.agentsOrg !== null
  )
    throw invalid(
      "instance_export: repositories [], refs and paths null, agentsOrg null: it reads the export only",
    );
  if (expiresAt === null)
    throw invalid("instance_export: a backup's token always expires");
}

/**
 * An export a live backup token of this account's started (a repository, a Project or the accounts),
 * written to its audit log as the account's own act through that token: who sees an export there can
 * tell which token did it and revoke that one. 404 for any other token.
 */
function recordExport(
  context: Account.Context,
  tokenId: string,
  what: Credential.ExportedByToken,
  now: number,
): void {
  const entity = refreshEntity(context);
  const token = CredentialSql.select(context.sql, {
    accountId: entity.accountId,
    tokenId,
  });
  if (
    token === undefined ||
    token.kind !== "p" ||
    !Credential.isLive(token, now) ||
    !isInstanceExport(token.permissions)
  )
    throw noSuchToken();
  AuditActs.act(
    context,
    {
      actor: {
        by: { kind: "user", id: entity.accountId, owner: null, chain: [] },
        through: { kind: "token", id: tokenId, session: null },
        login: entity.login,
      },
      admin: true,
      now,
    },
    () =>
      AuditSql.entry(context.sql, {
        what: "export",
        who: null,
        on: { kind: "account", id: entity.accountId },
        before: null,
        after: { token: tokenId, ...what },
      }),
  );
}

/**
 * A personal token, its expiry resolved, no later than `by.end`. Only a person's manages an
 * organization's agents: an agent's is refused (422). One naming `instance_export` is held to
 * requireInstanceExportMaker.
 */
async function createToken(
  context: Account.Context,
  body: Credential.TokenCreateBody,
  now: number,
  by: CredentialGiver,
  /** gh's device flow: the person's own hands, shown as theirs alone (Credential.Def's ownHands). */
  ownHands: boolean,
  standing?: () => void,
): Promise<Credential.TokenCreated> {
  if (body.agentsOrg !== null && context.entity.type !== "User")
    throw invalid("agentsOrg: only a person's token manages agents");
  if (isInstanceExport(body.permissions)) {
    if (body.expires.kind === "never")
      throw invalid("instance_export: a backup's token always expires");
    requireInstanceExportMaker(
      context,
      body,
      by,
      expiryAt(context, body, now, by.end),
    );
  }
  const minted = await mint(
    context,
    {
      ...body,
      kind: "p",
      openedBy: null,
      actor: by.actor,
      madeBy: by.madeBy,
      madeWith: by.madeWith,
      ownHands,
      expiresAt: expiryAt(context, body, now, by.end),
    },
    now,
    standing,
  );
  return { token: minted.token, view: viewOf(minted.val) };
}

/**
 * What gh's device-flow token may do (src/device/): GitHub's classic `repo`, `read:org` and
 * `workflow` as githost's permissions. Never administration, repository_hooks or agents.
 */
const DEVICE_PERMISSIONS: Readonly<Record<string, "read" | "write">> = {
  contents: "write",
  issues: "write",
  pull_requests: "write",
  actions: "write",
  checks: "write",
  secrets: "write",
  workflows: "write",
  metadata: "read",
};

/**
 * gh's device-flow token, approved on /login/device: on the raw text of the person's own web
 * session, as a full-access token is (a session no token opened, so a token can't make one), with
 * DEVICE_PERMISSIONS over `repositories`, ending at `expiresAt`. Made signed in, so it may give keys:
 * the approval page names that.
 */
async function createDeviceToken(
  context: Account.Context,
  credential: string,
  body: {
    readonly name: string;
    readonly repositories: "all" | readonly number[];
    readonly expiresAt: number;
  },
  now: number,
): Promise<Credential.TokenCreated> {
  const session = await liveToken(context, credential, now);
  if (context.entity.type !== "User" || session.kind !== "s")
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "A device is approved only by a person, signed in on the web",
    });
  if (session.openedBy !== null)
    throw new HttpError({
      status: 403,
      type: "token-session",
      message:
        "You signed in with a token, and a token can't approve a device. Sign in with your identity provider",
    });
  return await createToken(
    context,
    {
      name: body.name,
      full: false,
      permissions: DEVICE_PERMISSIONS,
      repositories: body.repositories,
      refs: null,
      paths: null,
      agentsOrg: null,
      expires: { kind: "at", at: body.expiresAt },
    },
    now,
    {
      madeBy: context.entity.accountId,
      madeWith: "signed-in",
      end: null,
      actor: AuditActs.selfActor(context.entity),
    },
    true,
    () => {
      const still = CredentialSql.selectByHash(context.sql, session.hash);
      if (still === undefined || !Credential.isLive(still, now))
        throw badCredentials();
    },
  );
}

/**
 * A person's full-access token, on the raw text of the web session they signed in to themselves: a
 * live session row no token opened. Any other credential is refused (403), a token-opened session
 * too, since it's the token's reach: a leaked token mustn't make another that its own expiry and
 * revocation don't end. It always ends (expiryAt: a person's is never `never`).
 */
async function createFullToken(
  context: Account.Context,
  credential: string,
  body: Credential.FullTokenBody,
  now: number,
): Promise<Credential.TokenCreated> {
  const session = await liveToken(context, credential, now);
  if (context.entity.type !== "User" || session.kind !== "s")
    throw fullIsMadeInASession();
  if (session.openedBy !== null)
    throw new HttpError({
      status: 403,
      type: "token-session",
      message:
        "You signed in with a token, and a token can't make a full-access one. Sign in with your identity provider",
    });
  return await createToken(
    context,
    {
      name: body.name,
      full: true,
      permissions: {},
      repositories: "all",
      refs: null,
      paths: null,
      agentsOrg: null,
      expires: body.expires,
    },
    now,
    {
      madeBy: context.entity.accountId,
      madeWith: "signed-in",
      end: null,
      actor: AuditActs.selfActor(context.entity),
    },
    false,
    () => {
      // Signed out (here, or everywhere) while this was under way: nothing is made.
      const still = CredentialSql.selectByHash(context.sql, session.hash);
      if (still === undefined || !Credential.isLive(still, now))
        throw badCredentials();
    },
  );
}

/** The earlier of two ends, null being never. */
const earlier = (a: number | null, b: number | null): number | null =>
  a === null || b === null ? (a ?? b) : Math.min(a, b);

/**
 * When a token with this body's `expires` ends: null never, which an agent's may, and a person's
 * fine-grained one, as GitHub's; a person's full token always ends (422). `end`, when the token
 * giving it ends, is the latest: the default is cut to it, and asking for longer is 422 with it.
 */
function expiryAt(
  context: Account.Context,
  { expires, full }: Credential.TokenCreateBody,
  now: number,
  end: number | null,
): number | null {
  const person = context.entity.type !== "Bot";
  if (expires.kind === "default")
    return earlier(person ? now + Credential.DEFAULT_TOKEN_MS : null, end);
  if (expires.kind === "never" && full && person)
    throw invalid("A person's full-access token always expires");
  const at = expires.kind === "at" ? expires.at : null;
  if (end !== null && (at === null || at > end))
    throw invalid(
      "expires_at: a token given on another ends when that one does, " +
        new Date(end).toISOString() +
        ", at the latest. Its person can make one that lasts longer, signed in",
    );
  return at;
}

/**
 * A web session for the account, opened by `opener`'s sign-in (null: sign-in's own), and ending no
 * later than it.
 */
async function openSession(
  context: Account.Context,
  opener: Pick<Credential.Val, "tokenId" | "expiresAt"> | null,
  now: number,
): Promise<Credential.SessionOpened> {
  return (
    await openSessionRow(
      context,
      opener,
      now,
      AuditActs.selfActor(context.entity),
    )
  ).opened;
}

/** openSession, with the session's own token id, and the audit log's actor for its act. */
async function openSessionRow(
  context: Account.Context,
  opener: Pick<Credential.Val, "tokenId" | "expiresAt"> | null,
  now: number,
  actor: Audit.Actor,
): Promise<{
  readonly opened: Credential.SessionOpened;
  readonly tokenId: string;
}> {
  const expiresAt = Math.min(
    now + Credential.SESSION_MS,
    opener?.expiresAt ?? Number.MAX_SAFE_INTEGER,
  );
  const minted = await mint(
    context,
    {
      kind: "s",
      name: "",
      full: true,
      permissions: {},
      repositories: "all",
      refs: null,
      paths: null,
      agentsOrg: null,
      expiresAt,
      openedBy: opener?.tokenId ?? null,
      actor,
      madeBy: null,
      madeWith: null,
      ownHands: false,
    },
    now,
  );
  return {
    opened: {
      session: minted.token,
      expiresAt,
      slides: opener === null,
      account: AccountOps.publicView(context.entity),
    },
    tokenId: minted.val.tokenId,
  };
}

/** Sign in with a full personal token: a web session. Any other credential is the one 401. */
async function signIn(
  context: Account.Context,
  credential: string,
  now: number,
): Promise<Credential.SessionOpened> {
  const token = await liveToken(context, credential, now);
  if (token.kind !== "p" || !token.full) throw badCredentials();
  return await openSession(context, token, now);
}

/** End the web session the caller holds: its own raw token is the authority. Anything else: nothing. */
async function endSession(
  context: Account.Context,
  credential: string,
): Promise<void> {
  const parsed = Credential.verifiable(credential);
  if (
    (parsed?.kind !== "s" && parsed?.kind !== "w") ||
    parsed.accountId !== context.entity.accountId
  )
    return;
  const hash = await Credential.hash(credential);
  if (parsed.kind === "w")
    CredentialSql.deleteBrowserSession(
      context.sql,
      context.entity.accountId,
      hash,
    );
  else CredentialSql.deleteSession(context.sql, context.entity.accountId, hash);
}

const noSuchToken = (): HttpError =>
  new HttpError({
    status: 404,
    type: "no-such-token",
    message: "No such live token",
  });

/** Revoke a personal token; the sessions its sign-in opened end with it. */
function revokeToken(
  context: Account.Context,
  tokenId: string,
  now: number,
  actor: Audit.Actor,
): boolean {
  const ref = { accountId: context.entity.accountId, tokenId };
  const token = CredentialSql.select(context.sql, ref);
  if (
    token === undefined ||
    token.kind !== "p" ||
    !Credential.isLive(token, now)
  )
    throw noSuchToken();
  AuditActs.act(context, { actor, now }, () =>
    CredentialSql.revoke(context.sql, ref, now),
  );
  CredentialSql.deleteSessionsOpenedBy(context.sql, ref);
  scheduleAfterChange(context);
  return AgentsOps.bumpGrantVersion(context, now);
}

/**
 * The live tokens `madeBy` made for this account end, with the sessions their sign-ins opened: they
 * left the organization that owns it (rev-authority A2b). Whether an agent's grant version went up,
 * for the route to deliver; false when there was nothing of theirs.
 */
function revokeMadeBy(
  context: Account.Context,
  madeBy: number,
  now: number,
): boolean {
  const { sql, entity } = context;
  // Nobody's act: it follows from their leaving, which the organization's log has.
  const ended = AuditActs.act(
    context,
    { actor: Audit.NOBODY, now, from: { act: null, why: "maker-left" } },
    () => CredentialSql.revokeTokensMadeBy(sql, entity.accountId, madeBy, now),
  );
  if (ended.length === 0) return false;
  for (const tokenId of ended)
    CredentialSql.deleteSessionsOpenedBy(sql, {
      accountId: entity.accountId,
      tokenId,
    });
  scheduleAfterChange(context);
  return AgentsOps.bumpGrantVersion(context, now);
}

/**
 * A new personal token in a live one's place (a person's full one isn't rotated, 403: they make the
 * next in their session; an agent's is, with `mayFull`), with its limits and its expiry's length, no later
 * than `by.end`, so a token never moves its own end; the old one ends. `bumped`: an agent's grant version went up with it, for the route to deliver.
 */
async function rotateToken(
  context: Account.Context,
  tokenId: string,
  now: number,
  by: CredentialGiver,
  mayFull: boolean,
): Promise<{ rotated: Credential.TokenRotated; bumped: boolean }> {
  const ref = { accountId: context.entity.accountId, tokenId };
  const old = CredentialSql.select(context.sql, ref);
  if (old === undefined || old.kind !== "p" || !Credential.isLive(old, now))
    throw noSuchToken();
  if (old.full && (context.entity.type !== "Bot" || !mayFull))
    throw fullIsMadeInASession();
  // Its next is made as the first was: by its administrator, signed in.
  if (isInstanceExport(old.permissions))
    requireInstanceExportMaker(context, old, by, old.expiresAt);
  // One act: the new token made and the old one ended.
  const act = crypto.randomUUID();
  const minted = await mint(
    context,
    {
      kind: "p",
      act,
      actor: by.actor,
      madeBy: by.madeBy,
      madeWith: by.madeWith,
      name: old.name,
      ownHands: old.ownHands,
      appId: old.appId,
      full: old.full,
      permissions: old.permissions,
      repositories: old.repositories,
      refs: old.refs,
      paths: old.paths,
      agentsOrg: old.agentsOrg,
      expiresAt: earlier(
        old.expiresAt === null ? null : now + (old.expiresAt - old.createdAt),
        by.end,
      ),
      openedBy: null,
    },
    now,
  );
  // After the await: the old token may have been revoked meanwhile; ending it again changes nothing.
  AuditActs.act(context, { actor: by.actor, now, act }, () =>
    CredentialSql.revoke(context.sql, ref, now),
  );
  const sessions = CredentialSql.deleteSessionsOpenedBy(context.sql, ref);
  scheduleAfterChange(context);
  const bumped = AgentsOps.bumpGrantVersion(context, now);
  return {
    rotated: {
      token: minted.token,
      view: viewOf(minted.val),
      ended: { tokenId, sessions },
    },
    bumped,
  };
}

/** The full token an agent holds for its own: what replacing its credentials leaves it. */
const REPLACEMENT_TOKEN = {
  kind: "p",
  name: "replacement",
  full: true,
  permissions: {},
  repositories: "all",
  refs: null,
  paths: null,
  agentsOrg: null,
  openedBy: null,
  ownHands: false,
} as const satisfies Omit<
  CredentialMint,
  "madeBy" | "madeWith" | "expiresAt" | "actor"
>;

/**
 * One new full token in place of everything this agent signed in with: its personal tokens, the web
 * sessions they opened and its connected apps end, and its grant version goes up (for the route to
 * deliver), so a seal from before is refused at repo. A session its runner holds keeps its own
 * token: no token of the agent's could have got it, and it lasts an hour at most. `check` runs
 * after the last await, in the stretch that writes, so it judges the agent as it's changed.
 */
async function replaceTokens(
  context: Account.Context,
  // An agent's token lasts until it's revoked, unless what gives it ends (endGivenBy).
  by: CredentialGiver,
  now: number,
  check: () => void,
): Promise<{ created: Credential.TokenCreated; bumped: boolean }> {
  const next = await fresh(context, "p");
  return AuditActs.act(context, { actor: by.actor, now }, () => {
    check();
    CredentialSql.revokeAll(context.sql, context.entity.accountId, now);
    ConnectorSql.revokeAll(context.sql, now);
    const minted = store(
      context,
      {
        ...REPLACEMENT_TOKEN,
        actor: by.actor,
        madeBy: by.madeBy,
        madeWith: by.madeWith,
        expiresAt: by.end,
      },
      next,
      now,
    );
    const bumped = AgentsOps.bumpGrantVersion(context, now);
    return {
      created: { token: minted.token, view: viewOf(minted.val) },
      bumped,
    };
  });
}

/**
 * Say ended tokens are due to go at `dueAt`: set the wake mark and enqueue, unless it's already due
 * as soon. An earlier time takes a new generation, so the message queued for the later one finds
 * itself stale and does nothing.
 */
function scheduleRetention(context: Account.Context, dueAt: number): void {
  const { sql, entity } = context;
  const mark = CredentialSql.selectRetention(sql, entity.accountId);
  if (mark !== undefined && mark.dueAt <= dueAt) return;
  const generation = (mark?.generation ?? 0) + 1;
  CredentialSql.upsertRetention(sql, {
    accountId: entity.accountId,
    dueAt,
    generation,
  });
  QueueSql.enqueue(
    sql,
    { type: "credential/retention", generation },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: dueAt },
  );
}

/** Schedule what the account's tokens as they now stand call for: retention, and an agent's warning. */
function scheduleAfterChange(context: Account.Context): void {
  EndingOps.schedule(context, Date.now());
  const due = CredentialSql.nextEndedDue(context.sql, context.entity.accountId);
  if (due !== null) scheduleRetention(context, due);
}

/**
 * The retention message: stale (its generation isn't the mark's) does nothing. Otherwise the mark
 * is cleared first, so a drop leaves it unset, then a page of ended tokens goes and the mark is set
 * for the next.
 */
function retain(
  context: Account.Context,
  generation: number,
  now: number,
): void {
  const { sql, entity } = context;
  const mark = CredentialSql.selectRetention(sql, entity.accountId);
  if (mark?.generation !== generation) return;
  CredentialSql.deleteRetention(sql, entity.accountId);
  const deleted = CredentialSql.pruneEnded(sql, now);
  if (deleted >= CredentialSql.RETENTION_PAGE) scheduleRetention(context, now);
  else scheduleAfterChange(context);
}

export type {
  CredentialRunnerSeal as RunnerSeal,
  CredentialGiver as Giver,
  CredentialMint as Mint,
  CredentialMinted as Minted,
  CredentialVerifyParams as VerifyParams,
};
/**
 * End every credential of a person, the account staying live: personal tokens revoked, web
 * sessions deleted, the apps they connected cut off. How many tokens and sessions ended. They sign
 * in again through their identity; a seal already minted lasts its minute.
 */
function endCredentials(
  context: Account.Context,
  now: number,
  actor: Audit.Actor,
): number {
  return AuditActs.act(context, { actor, now }, () => {
    const ended = CredentialSql.revokeAll(
      context.sql,
      context.entity.accountId,
      now,
    );
    ConnectorSql.revokeAll(context.sql, now);
    return ended.length;
  });
}

/**
 * Whether the credential whose hash is `hash` (Credential.hash: SHA-256, hex) still stands for
 * this account: the account live, and the hash a live token of its own (a personal token or a web
 * session), an agent's session token whose session may still hold one (a retired agent's while its
 * runner stops it: Session.mayHoldToken), or a connector's standing grant. A front asks this on each request it serves from a cached seal (POST /rate/charge), so a
 * credential revoked or expired stops on its next request, as main's verify did, not when the
 * cached seal ends. Reads only.
 */
function standsByHash(
  context: Account.Context,
  hash: string,
  now: number,
): boolean {
  const entity = refreshEntity(context);
  if (entity.type === "Organization" || entity.revokedAt !== null) return false;
  const retired = entity.retiredAt !== null;
  const token = CredentialSql.selectByHash(context.sql, hash);
  if (token !== undefined)
    return (
      !retired &&
      token.accountId === entity.accountId &&
      Credential.isLive(token, now)
    );
  const session = CredentialSql.selectSessionToken(context.sql, hash);
  if (session !== undefined)
    return (
      session.accountId === entity.accountId &&
      session.expiresAt > now &&
      Session.mayHoldToken(
        entity,
        SessionSql.select(context.sql, {
          accountId: entity.accountId,
          id: session.session,
        }),
        now,
      )
    );
  return (
    !retired &&
    ConnectorOps.standing(
      context,
      hash,
      ConnectorOps.mcpResource(context.env),
      now,
    ) !== undefined
  );
}

export {
  mintBrowserCode,
  openBrowser,
  parseBrowserCodeBody,
  parseBrowserSignInBody,
  recordExport,
  standsByHash,
  endCredentials,
  fullIsMadeInASession,
  createFullToken,
  createToken,
  createDeviceToken,
  DEVICE_PERMISSIONS,
  giverOf,
  parseIssueBody,
  endGivenBy,
  endSession,
  isMeter,
  openSession,
  parseFullTokenBody,
  parseTokenBody,
  parseFrontVerifyBody,
  parseServiceVerifyBody,
  parseVerifyBody,
  replaceTokens,
  retain,
  revokeToken,
  revokeMadeBy,
  rotateToken,
  sealRunner,
  mintSessionToken,
  signIn,
  tokensOf,
  verify,
  viewOf,
};
