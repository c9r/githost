// The session cookie's names: auth's session text, opaque here, which web sets after a token
// sign-in and forgets when auth refuses it. auth's own endpoints set and clear it under the same
// names (its signin-flow.ts).

export const SESSION_COOKIE = "githost_session";
/** Over https, the session cookie's name: Secure, Path=/, no Domain. */
export const HOST_SESSION_COOKIE = "__Host-githost_session";
export const sessionCookieName = (https: boolean) =>
  https ? HOST_SESSION_COOKIE : SESSION_COOKIE;
/** Forget the session cookie, under either name. */
export function deleteSessionCookie(
  cookies: {
    delete(name: string, o: { path: string; secure?: boolean }): void;
  },
  https: boolean,
): void {
  cookies.delete(SESSION_COOKIE, { path: "/" });
  if (https) cookies.delete(HOST_SESSION_COOKIE, { path: "/", secure: true });
}
