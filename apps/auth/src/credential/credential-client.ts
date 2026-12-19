// The credential aspect's typed client (backend-client).
// One function per route in routes.ts, each one subrequest. The caller passes the credential the
// route accepts as `access.token`: a seal it minted, or a raw credential on the exchange routes.

import * as Client from "../client.ts";
import { query, segment } from "../client.ts";
import type * as Account from "../account/account.ts";
import type * as Credential from "./credential.ts";

/** `POST /verify`: a raw credential (`access.token`) to a principal seal for `aud`. Call `verifiable` first, to choose the object. */
async function verifyCredential(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Credential.VerifyBody,
): Promise<Credential.Verified> {
  const response = await Client.callAccount(access, ref, "POST", "/verify", {
    json: body,
  });
  return response.json<Credential.Verified>();
}

/**
 * `POST /verify/front`: auth's service scope verifying `body.credential` for the front `body.via`,
 * with auth's own service claim (purpose `verify`) as `access.token`.
 */
async function verifyForFront(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Credential.FrontVerifyBody,
): Promise<Credential.Verified> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/verify/front",
    { json: body },
  );
  return response.json<Credential.Verified>();
}

/** `POST /sessions`: sign in with a full personal token (`access.token`). */
async function openSession(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<Credential.SessionOpened> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/sessions",
    null,
  );
  return response.json<Credential.SessionOpened>();
}

/** `POST /sessions/oidc`: a web session for an account auth's sign-in resolved (auth `sign-in`). */
async function openOidcSession(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<Credential.SessionOpened> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/sessions/oidc",
    null,
  );
  return response.json<Credential.SessionOpened>();
}

/** `POST /browser/sessions`: auth's sign-in trades an agent's browser code for its page session. */
async function openBrowser(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Credential.BrowserSignInBody,
): Promise<Credential.BrowserOpened> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/browser/sessions",
    { json: body },
  );
  return response.json<Credential.BrowserOpened>();
}

/** `POST /browser/code`: the agent's own session asks for a code to sign its browser in with. */
async function browserCode(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Credential.BrowserCodeBody,
): Promise<Credential.BrowserCode> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/browser/code",
    { json: body },
  );
  return response.json<Credential.BrowserCode>();
}

/** `DELETE /sessions/current`: sign out: the session's own token (`access.token`) ends it. */
async function endSession(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<void> {
  await Client.callAccount(access, ref, "DELETE", "/sessions/current", null);
}

/** `POST /credential/leaked`: end the account's live credentials these hashes name (leaked-ops.ts). */
async function postLeaked(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Credential.LeakedBody,
): Promise<Credential.LeakedResult> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/credential/leaked",
    { json: body },
  );
  return response.json<Credential.LeakedResult>();
}

/** `GET /tokens`: the account's live tokens. */
async function listTokens(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<Credential.TokenList> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/tokens",
    null,
  );
  return response.json<Credential.TokenList>();
}

/**
 * `GET /apps/:appId`: a person's named token as GitHub's app (githost#112), for api under
 * S(api, apps); a 404 (HttpError) for an id no token shows as a program's.
 */
async function getApp(
  access: Client.AccountAccess,
  ref: Account.Ref,
  appId: number,
): Promise<Credential.App> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/apps/" + String(appId),
    null,
  );
  return await response.json<Credential.App>();
}

/** `POST /tokens`: make a token; its text is shown once. */
async function createToken(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Credential.TokenCreateBody,
): Promise<Credential.TokenCreated> {
  const response = await Client.callAccount(access, ref, "POST", "/tokens", {
    json: body,
  });
  return response.json<Credential.TokenCreated>();
}

/** `POST /tokens` from auth itself (`S(auth, issue)`): a new agent's first token, for its creator. */
async function issueToken(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Credential.IssueBody,
): Promise<Credential.TokenCreated> {
  return await createToken(access, ref, body);
}

/**
 * `POST /tokens/full`: a person's full-access token, its text shown once. `access.token` is their web
 * session's own text, not a seal: auth checks it's a session they signed in to themselves.
 */
async function createFullToken(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Credential.FullTokenBody,
): Promise<Credential.TokenCreated> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/tokens/full",
    { json: body },
  );
  return response.json<Credential.TokenCreated>();
}

/** `POST /tokens/made-by`: end the tokens `memberId` made here (`S(auth, member-left)`). */
async function revokeTokensMadeBy(
  access: Client.AccountAccess,
  ref: Account.Ref,
  memberId: number,
): Promise<void> {
  await Client.callAccount(access, ref, "POST", "/tokens/made-by", {
    json: { memberId },
  });
}

/**
 * `POST /tokens/:tokenId/exported`: an export a backup token started (`repository`, null for the
 * accounts), in its account's audit log (api's `S(api, instance-export)` acting for the account).
 */
async function recordTokenExport(
  access: Client.AccountAccess,
  ref: Account.Ref,
  tokenId: string,
  repository: number | null,
): Promise<void> {
  await Client.callAccount(
    access,
    ref,
    "POST",
    "/tokens/" + segment(tokenId) + "/exported",
    { json: { repository } },
  );
}

/** `POST /tokens/ending`: tell the person an agent answers to that its tokens end (auth `tree`). */
async function tellEnding(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Credential.EndingBody,
): Promise<void> {
  await Client.callAccount(access, ref, "POST", "/tokens/ending", {
    json: body,
  });
}

/** `DELETE /tokens/ending/:id`: the person forgets an agent whose tokens end at another time (auth `tree`). */
async function forgetEnding(
  access: Client.AccountAccess,
  ref: Account.Ref,
  agentId: number,
): Promise<void> {
  await Client.callAccount(
    access,
    ref,
    "DELETE",
    "/tokens/ending/" + String(agentId),
    null,
  );
}

/** `PUT /tokens/ending`: carry on these agents of the person's list, the queue does each; signed in. */
async function carryListed(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Credential.CarryBody,
): Promise<void> {
  await Client.callAccount(access, ref, "PUT", "/tokens/ending", {
    json: body,
  });
}

/** `GET /tokens/ending`: the person's agents whose tokens end within a week, or have ended. */
async function listEnding(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<Credential.EndingList> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/tokens/ending",
    null,
  );
  return response.json<Credential.EndingList>();
}

/** `PUT /tokens/end`: at an agent, its tokens go on until `expiresAt`; its owner, signed in. */
async function carryOn(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Credential.EndBody,
): Promise<Credential.EndBody> {
  const response = await Client.callAccount(access, ref, "PUT", "/tokens/end", {
    json: body,
  });
  return response.json<Credential.EndBody>();
}

/** `GET /tokens/:tokenId/agents`: the agents a token made, issued a token for or changed the grant of, a page by id. */
async function listTokenAgents(
  access: Client.AccountAccess,
  ref: Account.Ref,
  tokenId: string,
  q: { readonly after: number | null; readonly limit: number | null },
): Promise<Credential.TokenAgents> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/tokens/" + segment(tokenId) + "/agents" + query(q),
    null,
  );
  return response.json<Credential.TokenAgents>();
}

/** `POST /tokens/:tokenId/agents`: record an agent a token is issuing a token for (auth `tree`). */
async function addTokenAgent(
  access: Client.AccountAccess,
  ref: Account.Ref,
  tokenId: string,
  body: Credential.TokenAgentBody,
): Promise<void> {
  await Client.callAccount(
    access,
    ref,
    "POST",
    "/tokens/" + segment(tokenId) + "/agents",
    { json: body },
  );
}

/** `GET /tokens/:tokenId/runners`: the runners a token registered, a page by id. */
async function listTokenRunners(
  access: Client.AccountAccess,
  ref: Account.Ref,
  tokenId: string,
  q: { readonly after: string | null; readonly limit: number | null },
): Promise<Credential.TokenRunners> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/tokens/" + segment(tokenId) + "/runners" + query(q),
    null,
  );
  return response.json<Credential.TokenRunners>();
}

/** `POST /tokens/:tokenId/runners`: record a runner a token is registering (auth `runner`). */
async function addTokenRunner(
  access: Client.AccountAccess,
  ref: Account.Ref,
  tokenId: string,
  body: Credential.TokenRunnerBody,
): Promise<void> {
  await Client.callAccount(
    access,
    ref,
    "POST",
    "/tokens/" + segment(tokenId) + "/runners",
    { json: body },
  );
}

/** `DELETE /tokens/:tokenId`: revoke a token. */
async function revokeToken(
  access: Client.AccountAccess,
  ref: Account.Ref,
  tokenId: string,
): Promise<void> {
  await Client.callAccount(
    access,
    ref,
    "DELETE",
    "/tokens/" + segment(tokenId),
    null,
  );
}

/** `POST /tokens/:tokenId/rotate`: a new token in the old one's place; the old one and its sessions end. */
async function rotateToken(
  access: Client.AccountAccess,
  ref: Account.Ref,
  tokenId: string,
): Promise<Credential.TokenRotated> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/tokens/" + segment(tokenId) + "/rotate",
    null,
  );
  return response.json<Credential.TokenRotated>();
}

/** `DELETE /credentials`: end a person's every token, session and connected app. */
async function endCredentials(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<Credential.Ended> {
  const response = await Client.callAccount(
    access,
    ref,
    "DELETE",
    "/credentials",
    null,
  );
  return response.json<Credential.Ended>();
}

export {
  postLeaked,
  verifyCredential,
  verifyForFront,
  openSession,
  openOidcSession,
  openBrowser,
  browserCode,
  endSession,
  listTokens,
  getApp,
  listTokenAgents,
  addTokenAgent,
  tellEnding,
  forgetEnding,
  carryListed,
  listEnding,
  carryOn,
  listTokenRunners,
  addTokenRunner,
  createToken,
  issueToken,
  createFullToken,
  revokeToken,
  recordTokenExport,
  revokeTokensMadeBy,
  rotateToken,
  endCredentials,
};
