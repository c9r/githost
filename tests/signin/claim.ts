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

/** A browser at `base`: its cookies, and one request at a time with redirects not followed. */
class Browser {
  readonly cookies = new Map<string, string>();
  private readonly base: string;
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
  const callback = await b.go("GET", `${atIdp}&mock_user=${login}`);
  const join = await b.go("GET", callback);
  if (!join.startsWith("/join"))
    throw new Error(`claim: sign-in went to ${join}, not /join`);
  await b.go("POST", "/signin/join", { login });
  const claimed = await b.go("POST", "/signin/claim", {});
  if (!claimed.includes("claimed=1"))
    throw new Error(`claim: the claim went to ${claimed}`);
  const session = b.cookies.get("githost_session");
  if (session === undefined) throw new Error("claim: no session cookie");
  const r = await fetch(`${base}/api/v3/admin/users/${login}/authorizations`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${session}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ scopes: ["repo"], note: "first administrator" }),
  });
  const text = await r.text();
  if (r.status !== 201)
    throw new Error(`claim: the token -> ${r.status} ${text}`);
  const { token } = JSON.parse(text) as { token: string };
  return { token, session };
}
