// web's typed client for auth's Account routes (apps/auth/src/routes.ts ACCOUNT_ROUTES), as the
// backend skill shapes one: an access first (the namespace binding and the token the call carries),
// the object addressed from the parameters, and a non-2xx answer thrown as an ApiError, which is
// what web's pages already read a refusal as.
//
// The session cookie stays opaque to web: its text goes to auth as the bearer of POST /verify, which
// answers a principal seal and who it is. Web never reads a session's rows or holds a key that could
// check one; it only asks auth's `verifiable` which Account the text names, so the request reaches
// that Account's object with no lookup (credential.ts, "The format").

import { ApiError } from "../api-error.ts";
import {
  accountObjectName,
  verifiable,
  type Account,
  type Credential,
  type Rate,
} from "./auth-contract.ts";
import type { DomainNamespace, DomainResponse } from "./domain.ts";

/** What a call to an Account needs: the binding, and the token it carries (a raw credential or a seal). */
export interface AccountAccess {
  readonly AccountDomain: DomainNamespace;
  readonly token: string;
}

const BASE = "https://account.local";

/** A refusal's body as auth sends it ({type, message}), or as near as the answer allows. */
async function refusal(res: DomainResponse): Promise<ApiError> {
  const text = await res.text();
  let body: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed))
      body = Object.fromEntries(Object.entries(parsed));
  } catch {
    /* not JSON */
  }
  const message =
    typeof body.message === "string" ? body.message : `HTTP ${res.status}`;
  return new ApiError(res.status, message, body);
}

/** The call itself: the answer, or its refusal thrown. */
async function send(
  access: AccountAccess,
  accountId: number,
  method: string,
  path: string,
  body?: unknown,
): Promise<DomainResponse> {
  const domain = access.AccountDomain.getByName(
    accountObjectName({ accountId }),
  );
  const res = await domain.fetch(BASE + path, {
    method,
    headers: {
      authorization: `Bearer ${access.token}`,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  if (!res.ok) throw await refusal(res);
  return res;
}

/** A call whose answer is the route's JSON. */
async function call<T>(
  access: AccountAccess,
  accountId: number,
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  return (await send(access, accountId, method, path, body)).json<T>();
}

/** The answer to a credential that names no Account web may ask: auth's own refusal, without asking. */
const BAD = () =>
  new ApiError(401, "Bad credentials", {
    type: "bad_credentials",
    message: "Bad credentials",
  });

/**
 * POST /verify on the Account the credential names: its principal seal for `aud`, charging `meter`.
 * A credential whose text names no Account (or a kind verify doesn't take) is refused here, as auth
 * would refuse it, with no subrequest.
 */
async function verifyCredential(
  access: Pick<AccountAccess, "AccountDomain">,
  credential: string,
  body: {
    aud: readonly ("repo" | "auth")[];
    rid: string;
    meter: Rate.Meter | null;
  },
): Promise<Credential.Verified> {
  const parsed = verifiable(credential);
  if (parsed === null) throw BAD();
  return call<Credential.Verified>(
    { ...access, token: credential },
    parsed.accountId,
    "POST",
    "/verify",
    body,
  );
}

/** POST /sessions: sign in with a full personal token (the token is the bearer). Its text is shown once. */
async function openSession(
  access: Pick<AccountAccess, "AccountDomain">,
  token: string,
): Promise<Credential.SessionOpened> {
  const parsed = verifiable(token);
  if (parsed === null) throw BAD();
  return call<Credential.SessionOpened>(
    { ...access, token },
    parsed.accountId,
    "POST",
    "/sessions",
  );
}

/** DELETE /sessions/current: sign out; the session's own text ends it. */
async function endSession(
  access: Pick<AccountAccess, "AccountDomain">,
  session: string,
): Promise<void> {
  const parsed = verifiable(session);
  if (parsed === null) return;
  await send(
    { ...access, token: session },
    parsed.accountId,
    "DELETE",
    "/sessions/current",
  );
}

/** GET / on an Account, as the seal's principal sees it: everything to itself, the public view to others. */
async function getProfile(
  access: AccountAccess,
  accountId: number,
): Promise<Account.View> {
  return call<Account.View>(access, accountId, "GET", "/");
}

export {
  verifyCredential as verify,
  openSession,
  endSession,
  getProfile as profile,
};
