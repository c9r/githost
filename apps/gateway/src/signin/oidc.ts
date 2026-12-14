// OpenID Connect (Core 1.0, Discovery 1.0) and GitHub's OAuth, on WebCrypto in the Worker.
// A callback makes a fixed number of fetches: OIDC 3 at most (the token endpoint, plus discovery
// and JWKS when this isolate hasn't cached them), GitHub 3 (token, user, emails).

import type { JsonWebKey } from "@cloudflare/workers-types";
import {
  GOOGLE_ISSUER,
  type GitHubProvider,
  type OidcProvider,
  type Provider,
} from "./providers";
import { unb64url } from "./seal";
import type { External } from "./signin";

export type { External };

export class SignInError extends Error {
  constructor(
    readonly code: string,
    detail: string,
  ) {
    super(detail);
  }
}

const TIMEOUT_MS = 10_000;
const CACHE_MS = 3600_000;
/** Clock skew tolerated on exp, iat and nbf. */
const SKEW_S = 60;

interface Discovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
}

const discoveries = new Map<string, { at: number; doc: Discovery }>();
const jwksCache = new Map<string, { at: number; keys: JsonWebKey[] }>();

async function getJson(url: string, init?: RequestInit): Promise<unknown> {
  const res = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const text = await res.text();
  if (!res.ok)
    throw new SignInError(
      "provider",
      `${new URL(url).host} answered ${res.status}`,
    );
  try {
    return JSON.parse(text);
  } catch {
    throw new SignInError(
      "provider",
      `${new URL(url).host} answered something that isn't JSON`,
    );
  }
}

const isHttps = (u: unknown, issuer: string): u is string => {
  if (typeof u !== "string") return false;
  try {
    const x = new URL(u);
    // http only where the issuer itself is loopback http (the local mock IdP).
    return (
      x.protocol === "https:" ||
      (x.protocol === "http:" &&
        new URL(issuer).protocol === "http:" &&
        ["127.0.0.1", "localhost", "[::1]"].includes(new URL(issuer).hostname))
    );
  } catch {
    return false;
  }
};

export async function discover(issuer: string): Promise<Discovery> {
  const hit = discoveries.get(issuer);
  if (hit !== undefined && Date.now() - hit.at < CACHE_MS) return hit.doc;
  const doc = await getJson(
    `${issuer.replace(/\/+$/, "")}/.well-known/openid-configuration`,
  );
  const field = (k: string): unknown =>
    typeof doc === "object" && doc !== null ? Reflect.get(doc, k) : undefined;
  // Discovery §4.3: the document's issuer is exactly the one configured.
  if (field("issuer") !== issuer)
    throw new SignInError(
      "provider",
      `discovery says issuer ${String(field("issuer"))}, configured ${issuer}`,
    );
  const endpoint = (
    k: "authorization_endpoint" | "token_endpoint" | "jwks_uri",
  ): string => {
    const u = field(k);
    if (!isHttps(u, issuer))
      throw new SignInError(
        "provider",
        `discovery's ${k} is missing or not https`,
      );
    return u;
  };
  const d: Discovery = {
    issuer,
    authorization_endpoint: endpoint("authorization_endpoint"),
    token_endpoint: endpoint("token_endpoint"),
    jwks_uri: endpoint("jwks_uri"),
  };
  discoveries.set(issuer, { at: Date.now(), doc: d });
  return d;
}

async function jwks(uri: string, fresh: boolean): Promise<JsonWebKey[]> {
  const hit = jwksCache.get(uri);
  // A key id we don't know refreshes the set, but at most once a minute (rotation, not abuse).
  if (hit !== undefined && Date.now() - hit.at < (fresh ? 60_000 : CACHE_MS))
    return hit.keys;
  const doc = (await getJson(uri)) as { keys?: unknown };
  if (!Array.isArray(doc.keys))
    throw new SignInError("provider", "JWKS has no keys");
  const keys = doc.keys as JsonWebKey[];
  jwksCache.set(uri, { at: Date.now(), keys });
  return keys;
}

type ImportAlg = Parameters<SubtleCrypto["importKey"]>[2];
type VerifyAlg = Parameters<SubtleCrypto["verify"]>[0];
const ALGS: Record<
  string,
  { import: ImportAlg; verify: VerifyAlg; kty: string }
> = {
  RS256: {
    import: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    verify: { name: "RSASSA-PKCS1-v1_5" },
    kty: "RSA",
  },
  ES256: {
    import: { name: "ECDSA", namedCurve: "P-256" },
    verify: { name: "ECDSA", hash: "SHA-256" },
    kty: "EC",
  },
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function decodePart(s: string): Record<string, unknown> {
  const b = unb64url(s);
  if (b === undefined)
    throw new SignInError("token", "ID token isn't base64url");
  try {
    const v: unknown = JSON.parse(new TextDecoder().decode(b));
    if (isRecord(v)) return v;
  } catch {
    // fall through
  }
  throw new SignInError("token", "ID token isn't JSON");
}

/**
 * Verify an ID token (Core §3.1.3.7): signature by a key from the issuer's JWKS (RS256 or ES256;
 * never `none`, never HMAC), iss, aud (and azp when there are several audiences), exp, iat, nbf
 * and the nonce we sent. Returns its claims.
 */
export async function verifyIdToken(
  idToken: string,
  o: {
    issuer: string;
    jwksUri: string;
    clientId: string;
    nonce: string;
    now?: number;
  },
): Promise<Record<string, unknown>> {
  const [head, body, signature, ...more] = idToken.split(".");
  if (
    head === undefined ||
    body === undefined ||
    signature === undefined ||
    more.length > 0
  )
    throw new SignInError("token", "ID token isn't a JWS");
  const header = decodePart(head);
  const claims = decodePart(body);
  // A critical extension we don't understand means the token mustn't be accepted (RFC 7515 §4.1.11).
  if (header.crit !== undefined)
    throw new SignInError("token", "ID token has critical header extensions");
  const alg = ALGS[String(header.alg)];
  if (alg === undefined)
    throw new SignInError(
      "token",
      `ID token algorithm ${String(header.alg)} isn't accepted`,
    );
  const sig = unb64url(signature);
  if (sig === undefined)
    throw new SignInError("token", "ID token signature isn't base64url");
  const kid = typeof header.kid === "string" ? header.kid : undefined;
  /** A JWKS member's use or alg as the IdP's JSON may send it: null or "" counts as none given. */
  const unset = (v: unknown) => v === undefined || v === null || v === "";
  const pick = (keys: JsonWebKey[]) =>
    keys.filter(
      (k) =>
        k.kty === alg.kty &&
        (unset(k.use) || k.use === "sig") &&
        (unset(k.alg) || k.alg === header.alg) &&
        (kid === undefined || (k as { kid?: string }).kid === kid),
    );
  let candidates = pick(await jwks(o.jwksUri, false));
  if (candidates.length === 0) candidates = pick(await jwks(o.jwksUri, true));
  if (candidates.length === 0)
    throw new SignInError(
      "token",
      "no key in the issuer's JWKS matches the ID token",
    );
  const data = new TextEncoder().encode(`${head}.${body}`);
  let ok = false;
  for (const jwk of candidates.slice(0, 5)) {
    try {
      const { kty, n, e, crv, x, y } = jwk;
      const pub: JsonWebKey = {
        kty,
        ...(n !== undefined ? { n } : {}),
        ...(e !== undefined ? { e } : {}),
        ...(crv !== undefined ? { crv } : {}),
        ...(x !== undefined ? { x } : {}),
        ...(y !== undefined ? { y } : {}),
        ext: true,
      };
      const key = await crypto.subtle.importKey("jwk", pub, alg.import, false, [
        "verify",
      ]);
      if (await crypto.subtle.verify(alg.verify, key, sig, data)) {
        ok = true;
        break;
      }
    } catch {
      // a key we can't import: try the next
    }
  }
  if (!ok) throw new SignInError("token", "ID token signature doesn't verify");

  const now = Math.floor((o.now ?? Date.now()) / 1000);
  // Google documents both forms of its issuer.
  const issuers =
    o.issuer === GOOGLE_ISSUER
      ? [GOOGLE_ISSUER, "accounts.google.com"]
      : [o.issuer];
  if (!issuers.includes(claims.iss as string))
    throw new SignInError(
      "token",
      `ID token issuer ${String(claims.iss)} isn't ${o.issuer}`,
    );
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(o.clientId))
    throw new SignInError("token", "ID token isn't for this client");
  if ((aud.length > 1 || claims.azp !== undefined) && claims.azp !== o.clientId)
    throw new SignInError("token", "ID token's azp isn't this client");
  if (typeof claims.exp !== "number" || claims.exp + SKEW_S <= now)
    throw new SignInError("expired", "ID token has expired");
  if (typeof claims.iat !== "number" || claims.iat - SKEW_S > now)
    throw new SignInError("token", "ID token was issued in the future");
  if (typeof claims.nbf === "number" && claims.nbf - SKEW_S > now)
    throw new SignInError("token", "ID token isn't valid yet");
  if (typeof claims.nonce !== "string" || claims.nonce !== o.nonce)
    throw new SignInError("nonce", "ID token's nonce isn't the one sent");
  if (
    typeof claims.sub !== "string" ||
    claims.sub === "" ||
    claims.sub.length > 255
  )
    throw new SignInError("token", "ID token has no subject");
  return claims;
}

/** Where to send the browser to sign in. */
export async function authorizeUrl(
  p: Provider,
  o: { redirectUri: string; state: string; nonce: string; challenge: string },
): Promise<string> {
  const u = new URL(
    p.kind === "github"
      ? `${p.web}/login/oauth/authorize`
      : (await discover(p.issuer)).authorization_endpoint,
  );
  const q = u.searchParams;
  q.set("client_id", p.clientId);
  q.set("redirect_uri", o.redirectUri);
  q.set("state", o.state);
  q.set("code_challenge", o.challenge);
  q.set("code_challenge_method", "S256");
  if (p.kind === "github") {
    // read:user and user:email: the profile and the verified email addresses, nothing else.
    q.set("scope", "read:user user:email");
    q.set("allow_signup", "true");
  } else {
    q.set("response_type", "code");
    q.set("scope", "openid email profile");
    q.set("nonce", o.nonce);
  }
  return u.toString();
}

const tokenForm = (
  p: Provider,
  code: string,
  redirectUri: string,
  verifier: string,
) =>
  new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri,
    client_id: p.clientId,
    client_secret: p.clientSecret,
    code_verifier: verifier,
  });

async function exchange(
  url: string,
  p: Provider,
  code: string,
  redirectUri: string,
  verifier: string,
): Promise<Record<string, unknown>> {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
    },
    body: tokenForm(p, code, redirectUri, verifier),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  let v: Record<string, unknown> = {};
  try {
    v = await res.json<Record<string, unknown>>();
  } catch {
    // not JSON
  }
  // GitHub answers 200 with {error} for a bad or used code.
  if (!res.ok || typeof v.error === "string")
    throw new SignInError(
      "code",
      `the provider refused the code${typeof v.error === "string" ? ` (${v.error})` : ` (${res.status})`}`,
    );
  return v;
}

const localPart = (email: string | null) =>
  email !== null ? email.slice(0, email.indexOf("@")) : "";

/** The first of these that isn't "", else "". */
const firstNonEmpty = (...xs: string[]): string =>
  xs.find((x) => x !== "") ?? "";

/** Finish an OIDC sign-in: exchange the code, verify the ID token. */
export async function oidcCallback(
  p: OidcProvider,
  o: { code: string; redirectUri: string; verifier: string; nonce: string },
): Promise<External> {
  const d = await discover(p.issuer);
  const tok = await exchange(
    d.token_endpoint,
    p,
    o.code,
    o.redirectUri,
    o.verifier,
  );
  if (typeof tok.id_token !== "string")
    throw new SignInError("token", "the provider sent no ID token");
  const c = await verifyIdToken(tok.id_token, {
    issuer: d.issuer,
    jwksUri: d.jwks_uri,
    clientId: p.clientId,
    nonce: o.nonce,
  });
  const raw = typeof c.email === "string" ? c.email.trim().toLowerCase() : null;
  // Only an email the provider says it verified counts (a string "true" too: some IdPs send one),
  // and only plain ASCII (no Unicode lookalikes matching a domain or an invite).
  let verified =
    raw !== null &&
    /^[\x21-\x7e]+@[\x21-\x7e]+$/.test(raw) &&
    (c.email_verified === true || c.email_verified === "true");
  // Google: an address at a company's domain proves membership only when that company's Workspace
  // manages the account (`hd`). A personal Google account registered with alice@corp.example is
  // "verified" but says nothing about being at corp.example now.
  if (verified && p.id === "google") {
    const domain = raw!.slice(raw!.lastIndexOf("@") + 1);
    verified =
      domain === "gmail.com" || domain === "googlemail.com" || c.hd === domain;
  }
  const email = verified ? raw : null;
  const name = typeof c.name === "string" ? c.name : "";
  const pref =
    typeof c.preferred_username === "string"
      ? c.preferred_username.replace(/@.*$/, "")
      : "";
  return {
    provider: p.id,
    issuer: d.issuer,
    subject: c.sub as string,
    email,
    emails: email !== null ? [email] : [],
    unverifiedEmail: raw !== null && !verified,
    name,
    suggest: firstNonEmpty(pref, localPart(email), name),
  };
}

/** Finish a GitHub sign-in: exchange the code, read the user and their verified emails. */
export async function githubCallback(
  p: GitHubProvider,
  o: { code: string; redirectUri: string; verifier: string },
): Promise<External> {
  const tok = await exchange(
    `${p.web}/login/oauth/access_token`,
    p,
    o.code,
    o.redirectUri,
    o.verifier,
  );
  if (typeof tok.access_token !== "string")
    throw new SignInError("token", "GitHub sent no access token");
  const headers = {
    authorization: `Bearer ${tok.access_token}`,
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
    "user-agent": "githost-signin",
  };
  const [user, emails] = (await Promise.all([
    getJson(`${p.api}/user`, { headers }),
    getJson(`${p.api}/user/emails`, { headers }),
  ])) as [Record<string, unknown>, unknown];
  if (typeof user.id !== "number" && typeof user.id !== "string")
    throw new SignInError("provider", "GitHub's user has no id");
  const list = Array.isArray(emails)
    ? (emails as { email?: unknown; verified?: unknown; primary?: unknown }[])
    : [];
  const ok = list
    .filter(
      (e) =>
        typeof e.email === "string" &&
        e.verified === true &&
        /^[\x21-\x7e]+@[\x21-\x7e]+$/.test(e.email),
    )
    .map((e) => ({
      email: (e.email as string).toLowerCase(),
      primary: e.primary === true,
    }));
  const email = ok.find((e) => e.primary)?.email ?? ok[0]?.email ?? null;
  return {
    provider: p.id,
    issuer: p.web,
    subject: String(user.id),
    email,
    emails: [...new Set(ok.map((e) => e.email))].slice(0, 20),
    unverifiedEmail: ok.length === 0 && list.length > 0,
    name: typeof user.name === "string" ? user.name : "",
    suggest: typeof user.login === "string" ? user.login : localPart(email),
  };
}
