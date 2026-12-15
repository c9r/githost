// Sign in with a name and token (agents, and people an administrator gave a token): auth's
// POST /sessions on the Account the token names opens a web session, whose text web sets as the
// cookie and never reads. The name is the form's check that the token is the one meant: a token of
// another account opens a session that's ended at once, and the form says they don't match.
//
// Shed as identify() sheds a cookie: a token that names no account, or that auth refuses, is
// charged to the caller's address on the AnonLimiter, so guessing costs the guesser's bucket.

import { verifiable } from "@githost/auth/credential";
import * as CredentialClient from "@githost/auth/credential-client";
import { HttpError } from "@githost/lib/http-error";
import type { AccountNamespace } from "./identity";

export type TokenSignIn =
  /** A session for the cookie, and when it ends (ms). */
  | { kind: "session"; session: string; expiresAt: number }
  /** The name and token don't match an identity here. */
  | { kind: "refused" }
  /** The address is over its limit: the page is a 429. */
  | { kind: "limited" };

export interface TokenSignInDeps {
  AccountDomain: AccountNamespace;
  /** Counts one subrequest (the page's Budget). */
  spend(what: string): void;
  /** Charges the caller's address one refusal: whether it's still under (identity.ts chargeAddress). */
  chargeAddress(): Promise<boolean>;
}

/**
 * `token` to a web session for the account called `name`. One subrequest for a token that names an
 * account, one more when it's another account's (its session ended) or refused (the address charged).
 */
export async function signInWithToken(
  name: string,
  token: string,
  deps: TokenSignInDeps,
): Promise<TokenSignIn> {
  const refused = async (): Promise<TokenSignIn> =>
    (await deps.chargeAddress()) ? { kind: "refused" } : { kind: "limited" };
  const named = verifiable(token);
  if (named === null) return refused();
  const ref = { accountId: named.accountId };
  let opened: Awaited<ReturnType<typeof CredentialClient.openSession>>;
  try {
    deps.spend("auth session");
    opened = await CredentialClient.openSession(
      { AccountDomain: deps.AccountDomain, token },
      ref,
    );
  } catch (e) {
    if (e instanceof HttpError && (e.status === 401 || e.status === 403))
      return refused();
    throw e;
  }
  if (opened.account.login.toLowerCase() !== name.toLowerCase()) {
    deps.spend("auth session end");
    await CredentialClient.endSession(
      { AccountDomain: deps.AccountDomain, token: opened.session },
      ref,
    ).catch(() => {});
    return { kind: "refused" };
  }
  return {
    kind: "session",
    session: opened.session,
    expiresAt: opened.expiresAt,
  };
}
