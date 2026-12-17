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

/**
 * How many of each session cookie name a request carried, from its Cookie header: names and
 * counts only, never a value. Two of one name is a stale cookie beside a fresh one (a different
 * Path or Domain the delete above doesn't reach), and which the browser sends first can vary.
 */
export function sessionCookieCounts(header: string | null): string {
  const counts = new Map<string, number>();
  for (const part of (header ?? "").split(";")) {
    const name = part.split("=", 1)[0]?.trim() ?? "";
    if (name === SESSION_COOKIE || name === HOST_SESSION_COOKIE)
      counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return [HOST_SESSION_COOKIE, SESSION_COOKIE]
    .filter((n) => counts.has(n))
    .map((n) => `${n}×${String(counts.get(n))}`)
    .join(",");
}

/**
 * One log line for a page's session check (web logs nothing else of it, and Cloudflare's
 * invocation logs are off): which session cookies came, the account the cookie names, what auth's
 * verify made of it, and whether the answer drops the cookie. Never a cookie's value or a path.
 */
export function sessionLine(o: {
  cookies: string;
  account: number | null;
  outcome: string;
  drop: boolean;
  method: string;
  rid: string;
}): string {
  return `web session: account=${o.account === null ? "none" : String(o.account)} outcome=${o.outcome} drop=${String(o.drop)} cookies=${o.cookies === "" ? "none" : o.cookies} method=${o.method} rid=${o.rid}`;
}
