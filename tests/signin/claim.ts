// Claiming a fresh instance's first site administrator, as an operator does (docs/selfhost/signin.md),
// over plain HTTP: the mock IdP (./mock-idp.ts) as the instance's OIDC provider, the setup's claim
// code (ADMIN_CLAIM), and the person's own session turned into a full API token. Shared by the demo
// seed (scripts/seed-system.ts, scripts/demo-system.ts) and the battery (tests/battery).
//
//   const idp = await claimIdp(base, ["ines"]);         // before serve starts: its env goes to serve
//   … serve with { ADMIN_CLAIM: code, ...idp.env } …
//   const token = await claimFirstAdmin(base, code, "ines");
//
// Node built-ins only, besides the mock IdP.
import { startMockIdp } from "./mock-idp.ts";

/** The mock IdP as one OIDC provider whose users are `logins`, for an instance at `base`. */
export async function claimIdp(
  base: string,
  logins: readonly string[],
  name = "Orbit SSO",
): Promise<{
  /** serve's sign-in environment: AUTH_OIDC_ISSUER, _CLIENT_ID, _CLIENT_SECRET, _NAME. */
  readonly env: Readonly<Record<string, string>>;
  readonly close: () => Promise<unknown>;
}> {
  const callback = (p: string) => `${base}/signin/${p}/callback`;
  const idp = await startMockIdp({
    users: Object.fromEntries(
      logins.map((login) => [
        login,
        { sub: `00u-${login}`, login, email: `${login}@claim.test` },
      ]),
    ),
    clients: {
      github: {
        id: "gh-client",
        secret: "gh-secret",
        redirect: callback("github"),
      },
      google: {
        id: "g-client",
        secret: "g-secret",
        redirect: callback("google"),
      },
      oidc: {
        id: "claim-client",
        secret: "claim-secret",
        redirect: callback("oidc"),
      },
    },
  });
  // Only the OIDC provider: one sign-in button.
  const env: Record<string, string> = Object.fromEntries(
    Object.entries(idp.env()).filter(([k]) => k.startsWith("AUTH_OIDC_")),
  );
  env["AUTH_OIDC_NAME"] = name;
  return { env, close: idp.close };
}

let browsers = 0;
/** A sign-in's own address, in 198.18.0.0/15 (RFC 2544's, reserved for tests), one per browser. */
function nextAddress(): string {
  const n = browsers++;
  return `198.18.${Math.floor(n / 250) % 250}.${(n % 250) + 1}`;
}

/** A browser at `base`: its cookies, and one request at a time with redirects not followed. */
class Browser {
  readonly cookies = new Map<string, string>();
  private readonly base: string;
  /**
   * Where this browser says it is (`CF-Connecting-IP`): a person signs in from an address of their
   * own, and auth sheds anonymous sign-in steps by address. On a local system every request comes
   * from 127.0.0.1, so a run that signs in many people would meet the limit meant for one address.
   * In production Cloudflare sets the header itself and a client's is ignored.
   */
  private readonly address = nextAddress();
  constructor(base: string) {
    this.base = base;
  }

  /** The request's 3xx Location; anything else throws, naming what came back. */
  async go(
    method: string,
    to: string,
    form?: Record<string, string>,
  ): Promise<string> {
    const url = to.startsWith("http") ? to : this.base + to;
    const own = url.startsWith(this.base);
    const headers: Record<string, string> = {};
    if (own) headers["cf-connecting-ip"] = this.address;
    if (own && this.cookies.size > 0)
      headers["cookie"] = [...this.cookies]
        .map(([k, v]) => `${k}=${v}`)
        .join("; ");
    if (form !== undefined) {
      headers["content-type"] = "application/x-www-form-urlencoded";
      headers["origin"] = this.base;
    }
    const r = await fetch(url, {
      method,
      redirect: "manual",
      headers,
      body: form === undefined ? null : new URLSearchParams(form).toString(),
    });
    if (own)
      for (const c of r.headers.getSetCookie()) {
        const [pair = ""] = c.split(";");
        const at = pair.indexOf("=");
        if (at > 0) this.cookies.set(pair.slice(0, at), pair.slice(at + 1));
      }
    const location = r.headers.get("location") ?? "";
    if (r.status < 300 || r.status > 399 || location === "")
      throw new Error(`${method} ${to} -> ${r.status} ${await r.text()}`);
    return location;
  }
}

/**
 * Claim the instance at `base` for `login`, a user of claimIdp's, with the setup's `code`: sign in
 * with intent=claim, choose the login, claim; then a full token for them from their own session
 * (POST /api/v3/admin/users/:login/authorizations, the session's raw token as the bearer).
 */
export async function claimFirstAdmin(
  base: string,
  code: string,
  login: string,
): Promise<string> {
  return (await claimFirstAdminSession(base, code, login)).token;
}

/** As claimFirstAdmin, and the person's signed-in session too (githost_session), for pages. */
export async function claimFirstAdminSession(
  base: string,
  code: string,
  login: string,
): Promise<{ token: string; session: string }> {
  const b = new Browser(base);
  const atIdp = await b.go("POST", "/signin/oidc", { intent: "claim", code });
  const callback = await b.go(
    "GET",
    `${atIdp}&mock_user=${encodeURIComponent(login)}`,
  );
  const join = await b.go("GET", callback);
  if (!join.startsWith("/join"))
    throw new Error(`claim: sign-in went to ${join}, not /join`);
  await b.go("POST", "/signin/join", { login });
  const claimed = await b.go("POST", "/signin/claim", {});
  if (!claimed.includes("claimed=1"))
    throw new Error(`claim: the claim went to ${claimed}`);
  const session = b.cookies.get("githost_session");
  if (session === undefined) throw new Error("claim: no session cookie");
  const token = await ownToken(base, login, session, "first administrator");
  return { token, session };
}

/**
 * A person the administrator made signs in for the first time, as an operator hands them in
 * (docs/selfhost/signin.md): the administrator's one-time sign-in link (`POST /api/admin/signin/links`,
 * its `url`), then the mock IdP as `idpUser` (one of claimIdp's users, used by no one else: the
 * identity is linked to this account), then a full token minted from their own session. Only the
 * account itself makes a full-access token, so this is how anyone but the first administrator gets one.
 */
export async function signInByLink(
  base: string,
  linkUrl: string,
  login: string,
  idpUser: string,
): Promise<{ token: string; session: string }> {
  const b = new Browser(base);
  // The link names the instance's public origin, which may not be the address `base` reaches.
  const link = new URL(linkUrl, base);
  const join = await b.go("GET", link.pathname + link.search);
  if (!join.includes("/join/link"))
    throw new Error(`sign-in link: went to ${join}, not /join/link`);
  const atIdp = await b.go("POST", "/signin/oidc", { intent: "account" });
  const callback = await b.go(
    "GET",
    `${atIdp}&mock_user=${encodeURIComponent(idpUser)}`,
  );
  const landed = await b.go("GET", callback);
  const session = b.cookies.get("githost_session");
  if (session === undefined)
    throw new Error(`sign-in link: no session cookie (went to ${landed})`);
  const token = await ownToken(base, login, session, "signed in by link");
  return { token, session };
}

/**
 * A person whose identity the mock IdP already links (claimIdp's users, after their first sign-in)
 * signs in again: the IdP as `login`, then their session (githost_session). No secret: the mock IdP
 * takes whoever it's told, which is what a local demo wants (scripts/demo-signin.ts).
 */
export async function signInAgain(
  base: string,
  login: string,
): Promise<string> {
  const b = new Browser(base);
  const atIdp = await b.go("POST", "/signin/oidc", { intent: "signin" });
  const callback = await b.go(
    "GET",
    `${atIdp}&mock_user=${encodeURIComponent(login)}`,
  );
  const landed = await b.go("GET", callback);
  const session = b.cookies.get("githost_session");
  if (session === undefined)
    throw new Error(
      `sign-in: no session cookie for ${login} (went to ${landed})`,
    );
  return session;
}

/** A full token for `login`, minted with their own session's raw token as the bearer. */
async function ownToken(
  base: string,
  login: string,
  session: string,
  note: string,
): Promise<string> {
  const r = await fetch(`${base}/api/v3/admin/users/${login}/authorizations`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${session}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ scopes: ["repo"], note }),
  });
  const text = await r.text();
  if (r.status !== 201)
    throw new Error(`${login}'s own token -> ${r.status} ${text}`);
  return (JSON.parse(text) as { token: string }).token;
}
