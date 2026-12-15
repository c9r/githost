// A local identity provider for sign-in tests: real OpenID Connect (discovery, JWKS, RS256-signed
// ID tokens) at two issuers (/google and /oidc), and GitHub's OAuth endpoints (/github/login/oauth/…,
// /github/api/user and /user/emails). It checks what a real provider checks: the client id and
// secret, the exact redirect URI, PKCE (S256 only), and single-use codes that expire.
//
// The "consent" page lists the test's users as buttons (a real browser clicks one), or a test can
// skip it: GET /<issuer>/authorize?…&mock_user=<id> answers the redirect at once. `remember(area,
// user)` makes the provider answer at once as that user with no consent page, as GitHub does for
// an app someone has already authorized (so the Back button re-runs the redirect).
//
// Faults, per user: { nonce: "wrong" } (the ID token's nonce isn't the one sent), { expired: true }
// (the ID token expired an hour ago), { badSig: true } (signed with a key not in the JWKS),
// emailVerified: false (the email is unverified, at every issuer).
//
// Node built-ins only.
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  sign,
} from "node:crypto";
import { createServer } from "node:http";
import type { ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

type Area = "google" | "oidc" | "github";

/** A test user at the provider; the faults and extras are described above. */
export interface MockUser {
  sub?: string | undefined;
  githubId?: number | undefined;
  login?: string | undefined;
  email?: string | undefined;
  emailVerified?: boolean | undefined;
  extraEmails?: { email: string; verified: boolean }[] | undefined;
  name?: string | undefined;
  hd?: string | undefined;
  nonce?: "wrong" | undefined;
  expired?: boolean | undefined;
  badSig?: boolean | undefined;
}
export interface MockClient {
  id: string;
  secret: string;
  redirect: string;
}
export interface MockConfig {
  users: Record<string, MockUser>;
  clients: Record<Area, MockClient>;
}

/** An authorization code's grant; used once. */
interface Grant {
  area: Area;
  user: string;
  clientId: string;
  redirect: string | null;
  challenge: string | null;
  nonce: string | null;
  at: number;
  used?: boolean | undefined;
}

const b64u = (b: string | Buffer) => Buffer.from(b).toString("base64url");
const esc = (s: string | null) =>
  String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export async function startMockIdp(config: MockConfig) {
  const key = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const rogue = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const kid = b64u(randomBytes(8));
  const jwk = {
    ...key.publicKey.export({ format: "jwk" }),
    kid,
    use: "sig",
    alg: "RS256",
  };
  /** code → grant; a grant is used once. */
  const codes = new Map<string, Grant>();
  /** GitHub access token → user id. */
  const tokens = new Map<string, string>();
  /** What the tests can inspect: every token request, in order. */
  const log: { area: Area; code: string | null; used: boolean | null }[] = [];

  let base = "";
  const issuers: Record<"google" | "oidc", () => string> = {
    google: () => `${base}/google`,
    oidc: () => `${base}/oidc`,
  };

  const signJwt = (claims: object, k = key.privateKey, keyId = kid) => {
    const h = b64u(JSON.stringify({ alg: "RS256", typ: "JWT", kid: keyId }));
    const p = b64u(JSON.stringify(claims));
    return `${h}.${p}.${b64u(sign("sha256", Buffer.from(`${h}.${p}`), k))}`;
  };

  const send = (
    res: ServerResponse,
    status: number,
    body: string | object,
    headers: Record<string, string> = {},
  ) => {
    const isJson = typeof body !== "string";
    res.writeHead(status, {
      "content-type": isJson ? "application/json" : "text/html; charset=utf-8",
      "cache-control": "no-store",
      ...headers,
    });
    res.end(isJson ? JSON.stringify(body) : body);
  };
  const readForm = (req: AsyncIterable<unknown> & NodeJS.EventEmitter) =>
    new Promise<URLSearchParams>((resolve) => {
      let s = "";
      req.on("data", (d: string) => (s += d));
      req.on("end", () => resolve(new URLSearchParams(s)));
    });

  /** Per area, the user it answers as at once (an app already authorized), if any. */
  const remembered = new Map<Area, string>();
  function authorize(
    res: ServerResponse,
    area: Area,
    q: URLSearchParams,
    /** The mock_user chosen, or "" for none yet (the consent page). */
    user: string,
  ) {
    const client = config.clients[area];
    if (q.get("client_id") !== client.id)
      return send(res, 400, `<p>unknown client_id</p>`);
    // A provider never redirects to an unregistered URI: it shows an error instead.
    if (q.get("redirect_uri") !== client.redirect)
      return send(
        res,
        400,
        `<p>redirect_uri isn't registered: ${esc(q.get("redirect_uri"))}</p>`,
      );
    const back = new URL(client.redirect);
    const state = q.get("state") ?? "";
    if (state !== "") back.searchParams.set("state", state);
    if (area !== "github" && q.get("response_type") !== "code")
      return send(res, 400, "<p>response_type must be code</p>");
    if (
      q.get("code_challenge_method") !== "S256" ||
      (q.get("code_challenge") ?? "") === ""
    )
      return send(res, 400, "<p>PKCE S256 is required</p>");
    if (user === "deny") {
      back.searchParams.set("error", "access_denied");
      return send(res, 302, "", { location: back.toString() });
    }
    if (user === "") user = remembered.get(area) ?? "";
    if (user === "") {
      const tx = new URLSearchParams(q);
      return send(
        res,
        200,
        `<!doctype html><html lang="en"><title>Mock ${area} sign-in</title><main><h1>Sign in to the mock ${esc(area)}</h1>
        <form method="post">${[...tx].map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join("")}
        ${Object.keys(config.users)
          .map(
            (u) =>
              `<button name="mock_user" value="${esc(u)}">Continue as ${esc(u)}</button>`,
          )
          .join("\n")}
        <button name="mock_user" value="deny">Cancel</button></form></main></html>`,
      );
    }
    if (config.users[user] === undefined)
      return send(res, 400, "<p>no such user</p>");
    const code = b64u(randomBytes(24));
    codes.set(code, {
      area,
      user,
      clientId: client.id,
      redirect: q.get("redirect_uri"),
      challenge: q.get("code_challenge"),
      nonce: q.get("nonce"),
      at: Date.now(),
    });
    back.searchParams.set("code", code);
    return send(res, 302, "", { location: back.toString() });
  }

  function token(
    res: ServerResponse,
    area: Area,
    f: URLSearchParams,
    auth?: string,
  ) {
    const client = config.clients[area];
    let id = f.get("client_id");
    let secret = f.get("client_secret");
    if (auth?.startsWith("Basic ") === true) {
      const [basicId, basicSecret] = Buffer.from(auth.slice(6), "base64")
        .toString()
        .split(":");
      id = basicId ?? null;
      secret = basicSecret ?? null;
    }
    const code = f.get("code");
    const g = codes.get(code!);
    log.push({ area, code, used: g?.used ?? null });
    const bad = (error: string, status = 400) =>
      send(res, area === "github" ? 200 : status, { error });
    if (id !== client.id || secret !== client.secret)
      return bad("invalid_client", 401);
    if (g === undefined || g.area !== area)
      return bad(area === "github" ? "bad_verification_code" : "invalid_grant");
    if (g.used === true)
      return bad(area === "github" ? "bad_verification_code" : "invalid_grant");
    g.used = true;
    if (Date.now() - g.at > 60_000) return bad("invalid_grant");
    if (f.get("redirect_uri") !== g.redirect) return bad("invalid_grant");
    const verifier = f.get("code_verifier") ?? "";
    if (b64u(createHash("sha256").update(verifier).digest()) !== g.challenge)
      return bad("invalid_grant");
    const u = config.users[g.user];
    if (area === "github") {
      const t = `gho_mock${b64u(randomBytes(18))}`;
      tokens.set(t, g.user);
      return send(res, 200, {
        access_token: t,
        token_type: "bearer",
        scope: "read:user,user:email",
      });
    }
    if (u === undefined) throw new Error(`mock idp: no user ${g.user}`);
    const now = Math.floor(Date.now() / 1000);
    const claims = {
      iss: issuers[area](),
      aud: client.id,
      sub: u.sub ?? `${g.user}-sub`,
      iat: u.expired === true ? now - 7200 : now,
      exp: u.expired === true ? now - 3600 : now + 3600,
      nonce: u.nonce === "wrong" ? "not-the-nonce" : g.nonce,
      ...(u.email !== undefined
        ? { email: u.email, email_verified: u.emailVerified !== false }
        : {}),
      ...(u.name !== undefined ? { name: u.name } : {}),
      ...(u.login !== undefined ? { preferred_username: u.login } : {}),
      ...(u.hd !== undefined ? { hd: u.hd } : {}),
    };
    const idToken =
      u.badSig === true ? signJwt(claims, rogue.privateKey) : signJwt(claims);
    return send(res, 200, {
      access_token: b64u(randomBytes(18)),
      token_type: "Bearer",
      expires_in: 3600,
      id_token: idToken,
    });
  }

  function githubApi(res: ServerResponse, path: string, auth?: string) {
    const t = /^Bearer (.+)$/.exec(auth ?? "")?.[1];
    const user = t !== undefined ? tokens.get(t) : undefined;
    if (user === undefined)
      return send(res, 401, { message: "Bad credentials" });
    const u = config.users[user];
    if (u === undefined) throw new Error(`mock idp: no user ${user}`);
    if (path === "/user")
      return send(res, 200, {
        id: u.githubId ?? 1000 + Object.keys(config.users).indexOf(user),
        login: u.login ?? user,
        name: u.name ?? null,
        email: null,
      });
    if (path === "/user/emails") {
      const list =
        u.email !== undefined
          ? [
              {
                email: u.email,
                verified: u.emailVerified !== false,
                primary: true,
                visibility: "private",
              },
            ]
          : [];
      return send(res, 200, [
        ...list,
        ...(u.extraEmails ?? []).map((e) => ({
          ...e,
          primary: false,
          visibility: null,
        })),
      ]);
    }
    return send(res, 404, { message: "Not Found" });
  }

  const server = createServer(
    (req, res) =>
      void (async () => {
        const url = new URL(req.url!, base);
        const p = url.pathname;
        const m = /^\/(google|oidc)(\/.*)$/.exec(p);
        try {
          if (m !== null) {
            const area = m[1] as "google" | "oidc";
            const rest = m[2];
            const iss = issuers[area]();
            if (
              rest === "/.well-known/openid-configuration" &&
              req.method === "GET"
            )
              return send(res, 200, {
                issuer: iss,
                authorization_endpoint: `${iss}/authorize`,
                token_endpoint: `${iss}/token`,
                jwks_uri: `${iss}/jwks`,
                response_types_supported: ["code"],
                subject_types_supported: ["public"],
                id_token_signing_alg_values_supported: ["RS256"],
                code_challenge_methods_supported: ["S256"],
              });
            if (rest === "/jwks") return send(res, 200, { keys: [jwk] });
            if (rest === "/authorize" && req.method === "GET")
              return authorize(
                res,
                area,
                url.searchParams,
                url.searchParams.get("mock_user") ?? "",
              );
            if (rest === "/authorize" && req.method === "POST") {
              const f = await readForm(req);
              return authorize(res, area, f, f.get("mock_user") ?? "");
            }
            if (rest === "/token" && req.method === "POST")
              return token(
                res,
                area,
                await readForm(req),
                req.headers.authorization,
              );
          }
          if (p === "/github/login/oauth/authorize" && req.method === "GET")
            return authorize(
              res,
              "github",
              url.searchParams,
              url.searchParams.get("mock_user") ?? "",
            );
          if (p === "/github/login/oauth/authorize" && req.method === "POST") {
            const f = await readForm(req);
            return authorize(res, "github", f, f.get("mock_user") ?? "");
          }
          if (p === "/github/login/oauth/access_token" && req.method === "POST")
            return token(
              res,
              "github",
              await readForm(req),
              req.headers.authorization,
            );
          if (p.startsWith("/github/api/"))
            return githubApi(
              res,
              p.slice("/github/api".length),
              req.headers.authorization,
            );
          send(res, 404, { error: "not found" });
        } catch (e) {
          send(res, 500, { error: String(e) });
        }
      })(),
  );
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    base,
    log,
    codes,
    /** Answer at once as `user` from now on (undefined: show the consent page again). */
    remember: (area: Area, user: string | undefined) =>
      user === undefined ? remembered.delete(area) : remembered.set(area, user),
    env: (clients = config.clients) => ({
      AUTH_GITHUB_CLIENT_ID: clients.github.id,
      AUTH_GITHUB_CLIENT_SECRET: clients.github.secret,
      AUTH_GITHUB_URL: `${base}/github`,
      AUTH_GITHUB_API_URL: `${base}/github/api`,
      AUTH_GOOGLE_CLIENT_ID: clients.google.id,
      AUTH_GOOGLE_CLIENT_SECRET: clients.google.secret,
      AUTH_GOOGLE_ISSUER: `${base}/google`,
      AUTH_OIDC_ISSUER: `${base}/oidc`,
      AUTH_OIDC_CLIENT_ID: clients.oidc.id,
      AUTH_OIDC_CLIENT_SECRET: clients.oidc.secret,
      AUTH_OIDC_NAME: "Acme SSO",
    }),
    close: () => new Promise<unknown>((r) => server.close(r)),
  };
}
