// The credential aspect's typed client (backend-client).
// One function per route in routes.ts, each one subrequest. The caller passes the credential the
// route accepts as `access.token`: a seal it minted, or a raw credential on the exchange routes.

import * as Client from "../client.ts";
import { segment } from "../client.ts";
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

/** `DELETE /sessions/current`: sign out: the session's own token (`access.token`) ends it. */
async function endSession(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<void> {
  await Client.callAccount(access, ref, "DELETE", "/sessions/current", null);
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
  verifyCredential,
  verifyForFront,
  openSession,
  openOidcSession,
  endSession,
  listTokens,
  createToken,
  createFullToken,
  revokeToken,
  revokeTokensMadeBy,
  rotateToken,
  endCredentials,
};
