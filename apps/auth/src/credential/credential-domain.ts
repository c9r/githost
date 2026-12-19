// The credential aspect's routes (routes.ts): verify, web sessions and personal tokens. The edge has
// checked each caller against its row; these check the rest against the Account's own rows.
import { HttpError } from "@githost/lib/http-error";
import * as Credential from "./credential.ts";
import type * as Account from "../account/account.ts";
import * as AgentsOps from "../agents/agents-ops.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as AuditActs from "../audit/audit-acts.ts";
import * as CredentialOps from "./credential-ops.ts";
import * as EndingOps from "./ending-ops.ts";
import * as LeakedOps from "./leaked-ops.ts";
import * as EndingSql from "./ending-sql.ts";
import * as CredentialSql from "./credential-sql.ts";

const badCredentials = (): HttpError =>
  new HttpError({
    status: 401,
    type: "bad_credentials",
    message: "Bad credentials",
  });

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

/** Entries one page of a token's lists holds, at most, and when none is asked. */
const TOKEN_MADE_PAGE = 100;

/** How many a page of a token's list asks for: 422 for anything but 1 to TOKEN_MADE_PAGE. */
function pageLimit(params: URLSearchParams): number {
  const limit = Number(params.get("limit") ?? TOKEN_MADE_PAGE);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > TOKEN_MADE_PAGE)
    throw invalid("limit: 1 to " + TOKEN_MADE_PAGE);
  return limit;
}

/** The raw credential an exchange route was called with (the edge let nothing else through). */
function credentialOf(access: Account.ContextAccess): string {
  if (access.caller.kind !== "raw") throw badCredentials();
  return access.caller.credential;
}

/** POST /verify: the bearer to a principal seal for `aud`, charging the request's meter. */
async function postVerify(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const credential = credentialOf(access);
  const body = CredentialOps.parseVerifyBody(
    await AccountOps.readJson(request),
  );
  return AccountOps.json(
    await CredentialOps.verify(access.context, {
      ...body,
      credential,
      now: Date.now(),
    }),
  );
}

/**
 * POST /verify/front: auth's service scope verifying a credential for the front `via` (only auth's
 * own service claim reaches it). The credential rides in the body; the seal is minted as at /verify.
 */
async function postVerifyFront(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = CredentialOps.parseFrontVerifyBody(
    await AccountOps.readJson(request),
  );
  return AccountOps.json(
    await CredentialOps.verify(access.context, { ...body, now: Date.now() }),
  );
}

/** POST /sessions: sign in with a full personal token. */
async function postSessions(access: Account.ContextAccess): Promise<Response> {
  return AccountOps.json(
    await CredentialOps.signIn(
      access.context,
      credentialOf(access),
      Date.now(),
    ),
    201,
  );
}

/** POST /sessions/oidc: a session for the person auth's sign-in resolved to this account. */
async function postSessionsOidc(
  access: Account.ContextAccess,
): Promise<Response> {
  const { entity } = access.context;
  if (entity.type !== "User")
    throw new HttpError({
      status: 404,
      type: "not-a-person",
      message: "Only a person signs in",
    });
  if (entity.revokedAt !== null || entity.retiredAt !== null)
    throw new HttpError({
      status: 403,
      type: "revoked",
      message: "The account is revoked",
    });
  return AccountOps.json(
    await CredentialOps.openSession(access.context, null, Date.now()),
    201,
  );
}

/** POST /browser/code: a one-time code for the agent's own session to sign its browser in with. */
async function postBrowserCode(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = CredentialOps.parseBrowserCodeBody(
    await AccountOps.readJson(request),
  );
  return AccountOps.json(
    await CredentialOps.mintBrowserCode(access, body, Date.now()),
    201,
  );
}

/** POST /browser/sessions: auth's sign-in trades a browser code for the page cookie's session. */
async function postBrowserSessions(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = CredentialOps.parseBrowserSignInBody(
    await AccountOps.readJson(request),
  );
  return AccountOps.json(
    await CredentialOps.openBrowser(access.context, body, Date.now()),
    201,
  );
}

/** DELETE /sessions/current: sign out with the session's own token. */
async function deleteSessionCurrent(
  access: Account.ContextAccess,
): Promise<Response> {
  await CredentialOps.endSession(access.context, credentialOf(access));
  return new Response(null, { status: 204 });
}

/**
 * DELETE /credentials: a person's every token, session and connected app ends; the account stays.
 * The person themselves (signing out everywhere) or a site administrator (whose own Account says so,
 * 1). An agent's tokens end at /tokens, each one narrowing its grant.
 */
async function deleteCredentials(
  access: Account.ContextAccess,
): Promise<Response> {
  AccountOps.requireNotSession(access);
  if (!AccountOps.isSelf(access) && !(await AccountOps.isSiteAdmin(access)))
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "Only the person or a site administrator ends their credentials",
    });
  if (access.context.entity.type !== "User")
    throw new HttpError({
      status: 422,
      type: "invalid",
      message:
        "Only a person's credentials end together; an agent's end at its tokens",
    });
  const ended = CredentialOps.endCredentials(
    access.context,
    Date.now(),
    AuditActs.actorOf(access),
  );
  return AccountOps.json({ ended });
}

/**
 * GET /tokens: the live tokens and those lately ended (`revokedAt`, `expiresAt`), to the account itself, its person owner or an administrator, on a
 * full credential: a narrow one doesn't see the account's other tokens.
 */
async function getTokens(access: Account.ContextAccess): Promise<Response> {
  return AccountOps.json(await CredentialOps.tokensOf(access));
}

/**
 * POST /tokens: a personal token, for the account itself, its person owner or an administrator; or
 * one auth issues (a new agent's first token), under `S(auth, issue)`.
 */
async function postTokens(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const { caller } = access;
  const issued =
    caller.kind === "claims" && caller.opened.claims.kind === "service"
      ? caller.opened.claims
      : undefined;
  if (issued === undefined) {
    AccountOps.requireNotSession(access);
    AccountOps.requireFullCredential(access);
    AccountOps.refuseOpenedMaking(access);
    if (access.context.entity.type === "User")
      AccountOps.requireSignedIn(access);
    await AccountOps.requireSelfOwnerOrAdmin(access);
  }
  const now = Date.now();
  if (issued !== undefined) {
    // A new agent's first token, for its creator.
    const { madeWith, ...first } = CredentialOps.parseIssueBody(
      await AccountOps.readJson(request),
      now,
    );
    const madeBy = issued.acting.kind === "for" ? issued.acting.id : null;
    return AccountOps.json(
      await CredentialOps.createToken(
        access.context,
        first,
        now,
        {
          madeBy,
          madeWith,
          // As its body says: whoever asked has worked it out from the token they're on.
          end: null,
          actor: AuditActs.actorOf(access),
        },
        false,
      ),
      201,
    );
  }
  const body = CredentialOps.parseTokenBody(
    access.context.entity.type,
    await AccountOps.readJson(request),
    now,
  );
  if (body.full) throw CredentialOps.fullIsMadeInASession();
  return AccountOps.json(
    await CredentialOps.createToken(
      access.context,
      body,
      now,
      CredentialOps.giverOf(access),
      false,
    ),
    201,
  );
}

/** POST /tokens/full: the person's full-access token, on their session's own text. */
async function postTokensFull(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const credential = credentialOf(access);
  const now = Date.now();
  const body = CredentialOps.parseFullTokenBody(
    await AccountOps.readJson(request),
    now,
  );
  return AccountOps.json(
    await CredentialOps.createFullToken(access.context, credential, body, now),
    201,
  );
}

/** DELETE /tokens/:tokenId: revoke a personal token. */
async function deleteToken(
  access: Account.ContextAccess,
  tokenId: string,
): Promise<Response> {
  AccountOps.requireNotSession(access);
  AccountOps.requireFullCredential(access);
  await AccountOps.requireSelfOwnerOrAdmin(access);
  if (
    CredentialOps.revokeToken(
      access.context,
      tokenId,
      Date.now(),
      AuditActs.actorOf(access),
    )
  )
    await AgentsOps.deliverGrantChange(access, "The token is revoked");
  return new Response(null, { status: 204 });
}

/**
 * POST /tokens/:tokenId/exported `{repository}`: an export a backup token (program#375) started, in
 * the audit log, as this account's own act through that token. Only api, acting for this account
 * (exportTokenReader confirmed it's a site administrator); the token must be a live backup token of
 * its, or nothing is written (404). No subrequests.
 */
function postTokenExported(
  access: Account.ContextAccess,
  tokenId: string,
  body: unknown,
): Response {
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
      message: "Only api, acting for this account, records its exports",
    });
  const id = (v: unknown): v is number =>
    typeof v === "number" && Number.isSafeInteger(v) && v > 0;
  const { repository, project }: Readonly<Record<string, unknown>> =
    AccountOps.isRecord(body) ? body : {};
  const what: Credential.ExportedByToken | undefined =
    id(project) && repository === undefined
      ? { project }
      : project === undefined && (repository === null || id(repository))
        ? { repository }
        : undefined;
  if (what === undefined)
    throw new HttpError({
      status: 422,
      type: "invalid",
      message:
        "repository: a repository's id, or null for the accounts; or project: a Project's",
    });
  CredentialOps.recordExport(context, tokenId, what, Date.now());
  return new Response(null, { status: 204 });
}

/**
 * POST /credential/leaked `{hashes, where}`: the live credentials of this account they name end, and
 * its people hear where they were found (leaked-ops.ts). S(auth|repo, leaked) for this account only.
 */
async function postLeaked(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const { caller, context } = access;
  const forId =
    caller.kind === "claims" &&
    caller.opened.claims.kind === "service" &&
    caller.opened.claims.purpose === "leaked" &&
    caller.opened.claims.acting.kind === "for"
      ? caller.opened.claims.acting.id
      : undefined;
  if (forId !== context.entity.accountId)
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "Leaked credentials are ended at the account they belong to",
    });
  const body = LeakedOps.parseLeakedBody(await AccountOps.readJson(request));
  const { revoked, unknown, computers, grantChanged } = LeakedOps.revokeLeaked(
    context,
    body,
    Date.now(),
  );
  if (grantChanged)
    await AgentsOps.deliverGrantChange(access, "The leaked token is revoked");
  return AccountOps.json({ revoked, unknown, computers });
}

/**
 * POST /tokens/made-by `{memberId}`: the tokens that person made here end (they left the
 * organization that owns this agent; its walk calls, under `S(auth, member-left)`). Its grant
 * version goes up and reaches its home Tenant (1) when any did.
 */
async function postTokensMadeBy(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = await AccountOps.readJson(request);
  const memberId: unknown = AccountOps.isRecord(body)
    ? body["memberId"]
    : undefined;
  if (
    typeof memberId !== "number" ||
    !Number.isSafeInteger(memberId) ||
    memberId <= 0
  )
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "memberId: an account id",
    });
  if (CredentialOps.revokeMadeBy(access.context, memberId, Date.now()))
    await AgentsOps.deliverGrantChange(
      access,
      "Tokens its maker made are revoked",
    );
  return new Response(null, { status: 204 });
}

/**
 * GET /apps/:appId: the named token whose acts carry this app id (githost#112), to api for anyone
 * holding its slug. The id is random and shown only on those acts, so holding it is what lets one
 * ask: it is never a directory of a person's tokens. An id no token here shows as a program's (a
 * session's, gh's own hands, an agent's) gets the same 404, after the same one indexed read, as an
 * id no token has. A revoked token still answers: the acts it made still name it.
 */
function getApp(access: Account.ContextAccess, appIdParam: string): Response {
  const notFound = () =>
    new HttpError({ status: 404, type: "not-found", message: "Not Found" });
  const appId = Number(appIdParam);
  if (
    !Number.isSafeInteger(appId) ||
    appId <= 0 ||
    String(appId) !== appIdParam
  )
    throw notFound();
  const { context } = access;
  const token = CredentialSql.selectByAppId(context.sql, appId);
  if (
    token === undefined ||
    context.entity.type !== "User" ||
    token.ownHands ||
    token.name === ""
  )
    throw notFound();
  return AccountOps.json({ appId, name: token.name } satisfies Credential.App);
}

/**
 * GET /tokens/:tokenId/agents?after=&limit=: the agents this account's token made, issued a token
 * for or changed the grant of, by id, live token or not. To the account itself, on a full credential: a fine-grained token
 * doesn't see what another made.
 */
function getTokenAgents(
  access: Account.ContextAccess,
  tokenId: string,
  params: URLSearchParams,
): Response {
  AccountOps.requireNotSession(access);
  AccountOps.requireFullCredential(access);
  AccountOps.requireSelf(access);
  const after = Number(params.get("after") ?? 0);
  if (!Number.isSafeInteger(after) || after < 0)
    throw invalid("after: an agent's id");
  const limit = pageLimit(params);
  const rows = CredentialSql.pageTokenAgents(
    access.context.sql,
    tokenId,
    after,
    limit + 1,
  );
  const agents = rows.slice(0, limit);
  return AccountOps.json({
    agents,
    next: rows.length > limit ? (agents.at(-1)?.agentId ?? null) : null,
  } satisfies Credential.TokenAgents);
}

/** auth's own claim acting for this account, which records what its token makes: 403 otherwise. */
function requireForThis({ caller, context }: Account.ContextAccess): void {
  if (
    caller.kind !== "claims" ||
    caller.opened.claims.kind !== "service" ||
    caller.opened.claims.acting.kind !== "for" ||
    caller.opened.claims.acting.id !== context.entity.accountId
  )
    throw new HttpError({ status: 403, message: "Forbidden" });
}

/**
 * GET /tokens/:tokenId/runners?after=&limit=: the runners this account's token registered, here or at
 * an organization, by id, removed since or not. Read as getTokenAgents is.
 */
function getTokenRunners(
  access: Account.ContextAccess,
  tokenId: string,
  params: URLSearchParams,
): Response {
  AccountOps.requireNotSession(access);
  AccountOps.requireFullCredential(access);
  AccountOps.requireSelf(access);
  const limit = pageLimit(params);
  const rows = CredentialSql.pageTokenRunners(
    access.context.sql,
    tokenId,
    params.get("after") ?? "",
    limit + 1,
  );
  const runners = rows.slice(0, limit);
  return AccountOps.json({
    runners,
    next: rows.length > limit ? (runners.at(-1)?.runnerId ?? null) : null,
  } satisfies Credential.TokenRunners);
}

/**
 * POST /tokens/:tokenId/runners `{ownerId, runnerId, name}`: auth recording, for this account, a
 * runner its token is about to register for an organization (`S(auth, runner)`).
 */
async function postTokenRunner(
  access: Account.ContextAccess,
  tokenId: string,
  request: Request,
): Promise<Response> {
  requireForThis(access);
  const body = await AccountOps.readJson(request);
  if (
    !AccountOps.isRecord(body) ||
    typeof body.ownerId !== "number" ||
    !Number.isSafeInteger(body.ownerId) ||
    body.ownerId <= 0 ||
    typeof body.runnerId !== "string" ||
    typeof body.name !== "string"
  )
    throw invalid("Expected {ownerId, runnerId, name}");
  CredentialSql.insertTokenRunner(
    access.context.sql,
    tokenId,
    { ownerId: body.ownerId, runnerId: body.runnerId, name: body.name },
    Date.now(),
  );
  return new Response(null, { status: 204 });
}

/**
 * POST /tokens/:tokenId/agents `{agentId}`: auth recording, for this account, an agent its token is
 * about to be issued a token for (`S(auth, tree)`). A repeat changes nothing.
 */
async function postTokenAgent(
  access: Account.ContextAccess,
  tokenId: string,
  request: Request,
): Promise<Response> {
  const { context } = access;
  requireForThis(access);
  const body = await AccountOps.readJson(request);
  const agentId: unknown = AccountOps.isRecord(body)
    ? body["agentId"]
    : undefined;
  if (
    typeof agentId !== "number" ||
    !Number.isSafeInteger(agentId) ||
    agentId <= 0
  )
    throw invalid("agentId: an account id");
  CredentialSql.insertTokenAgent(context.sql, tokenId, agentId, Date.now());
  return new Response(null, { status: 204 });
}

const isTime = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** GET /tokens/ending: the account itself, on a full credential. */
function getTokensEnding(access: Account.ContextAccess): Response {
  AccountOps.requireNotSession(access);
  AccountOps.requireFullCredential(access);
  AccountOps.requireSelf(access);
  return AccountOps.json(EndingOps.list(access.context));
}

/** DELETE /tokens/ending/:id: an agent's tokens end at another time now (`S(auth, tree)`). 204, known or not. */
function deleteTokensEnding(
  access: Account.ContextAccess,
  id: string,
): Response {
  requireForThis(access);
  EndingSql.deleteEnding(access.context.sql, Number(id));
  return new Response(null, { status: 204 });
}

/** PUT /tokens/ending `{agents, expiresAt}`: the person, signed in, carries on agents of their list. 202. */
async function putTokensEnding(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  AccountOps.requireSignedIn(access);
  AccountOps.requireSelf(access);
  const body = await AccountOps.readJson(request);
  const agents: unknown = AccountOps.isRecord(body) ? body.agents : undefined;
  if (
    !AccountOps.isRecord(body) ||
    !isTime(body.expiresAt) ||
    !Array.isArray(agents) ||
    agents.length === 0 ||
    agents.length > Credential.MAX_ENDING ||
    !agents.every(isTime)
  )
    throw invalid(
      "Expected {agents, expiresAt}, at most " +
        String(Credential.MAX_ENDING) +
        " agents",
    );
  EndingOps.carryListed(
    access.context,
    { agents, expiresAt: body.expiresAt },
    Date.now(),
  );
  return new Response(null, { status: 202 });
}

/** PUT /tokens/end `{expiresAt}`: an agent's owner, signed in, carries it on. */
async function putTokensEnd(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = await AccountOps.readJson(request);
  if (!AccountOps.isRecord(body) || !isTime(body.expiresAt))
    throw invalid("Expected {expiresAt}");
  return AccountOps.json(
    await EndingOps.carryOn(access, { expiresAt: body.expiresAt }),
  );
}

/**
 * POST /tokens/ending `{agentId, login, chain, endsAt, madeAt, usedAt, warning}`: an agent that answers to this account
 * saying the last of its tokens ends (`S(auth, tree)`). A repeat changes nothing.
 */
async function postTokensEnding(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  requireForThis(access);
  const body = await AccountOps.readJson(request);
  if (
    !AccountOps.isRecord(body) ||
    typeof body.agentId !== "number" ||
    !Number.isSafeInteger(body.agentId) ||
    body.agentId <= 0 ||
    typeof body.login !== "string" ||
    !Array.isArray(body.chain) ||
    !body.chain.every(isTime) ||
    !isTime(body.endsAt) ||
    !isTime(body.madeAt) ||
    (body.usedAt !== null && !isTime(body.usedAt)) ||
    (body.warning !== "week" && body.warning !== "day")
  )
    throw invalid(
      "Expected {agentId, login, chain, endsAt, madeAt, usedAt, warning}",
    );
  const { agentId, login, chain, endsAt, madeAt, usedAt, warning } = body;
  EndingOps.hear(
    access.context,
    { agentId, login, chain, endsAt, madeAt, usedAt, warning },
    Date.now(),
  );
  return new Response(null, { status: 204 });
}

/** A rotation's grant change that its home didn't take: queued already; logged, not answered. */
function logUndelivered(error: unknown): void {
  console.error("token rotated; its grant change is queued", error);
}

/** POST /tokens/:tokenId/rotate: a new token in a live one's place; a person's, only signed in. */
async function postTokenRotate(
  access: Account.ContextAccess,
  tokenId: string,
): Promise<Response> {
  AccountOps.requireNotSession(access);
  if (access.context.entity.type === "User") AccountOps.requireSignedIn(access);
  else AccountOps.requireFullCredential(access);
  AccountOps.refuseOpenedMaking(access);
  await AccountOps.requireSelfOwnerOrAdmin(access);
  const { rotated, bumped } = await CredentialOps.rotateToken(
    access.context,
    tokenId,
    Date.now(),
    CredentialOps.giverOf(access),
    AccountOps.isSelf(access) || (await AccountOps.isSiteAdmin(access)),
  );
  // The new token is shown either way: a 503 here would lose it, and the old one is already over.
  if (bumped)
    await AgentsOps.deliverGrantChange(access, "The token is rotated").catch(
      logUndelivered,
    );
  return AccountOps.json(rotated, 201);
}

export {
  deleteCredentials,
  deleteSessionCurrent,
  deleteToken,
  deleteTokensEnding,
  getApp,
  getTokenAgents,
  getTokenRunners,
  getTokens,
  getTokensEnding,
  postBrowserCode,
  postBrowserSessions,
  postLeaked,
  postSessions,
  postSessionsOidc,
  postTokenAgent,
  postTokenExported,
  postTokenRotate,
  postTokenRunner,
  postTokens,
  postTokensEnding,
  postTokensFull,
  postTokensMadeBy,
  postVerify,
  postVerifyFront,
  putTokensEnd,
  putTokensEnding,
};
