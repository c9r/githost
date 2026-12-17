// The provider's side of a sign-in: OpenID Connect (Core 1.0, Discovery 1.0) for Google and a
// generic OIDC provider, and GitHub's OAuth, on Web Crypto. Copied from the gateway's, typed.
// A start makes at most 1 fetch (OIDC discovery, when this isolate hasn't cached it). A callback
// makes at most 4: GitHub's token, user and emails; or OIDC's token, discovery and the JWKS, which
// an unknown key id refreshes once.
import { unb64url } from "@githost/lib/bytes";
import type * as Service from "../service/service.ts";
import type * as SignInOps from "./signin-ops.ts";
import { GOOGLE_ISSUER, type Provider } from "./providers.ts";

/** A sign-in that failed at the provider, with the code the sign-in page shows. */
class SignInError extends Error {
  readonly code: Service.SignInError;
  constructor(code: Service.SignInError, detail: string) {
    super(detail);
    this.code = code;
  }
}

const TIMEOUT_MS = 10_000;
const CACHE_MS = 3_600_000;
/** An unknown key id refreshes the JWKS, at most this often (rotation, not abuse). */
const REFRESH_MS = 60_000;
/** Clock skew tolerated on exp, iat and nbf. */
const SKEW_S = 60;
/** The most JWKS keys tried against one signature. */
const MAX_CANDIDATES = 5;

interface Discovery {
  readonly issuer: string;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly jwksUri: string;
}

/** A JWKS member, the fields read of it. */
interface Jwk {
  readonly kty: string;
  readonly use: string | undefined;
  readonly alg: string | undefined;
  readonly kid: string | undefined;
  readonly n: string | undefined;
  readonly e: string | undefined;
  readonly crv: string | undefined;
  readonly x: string | undefined;
  readonly y: string | undefined;
}

const discoveries = new Map<string, { at: number; doc: Discovery }>();
const jwksCache = new Map<string, { at: number; keys: readonly Jwk[] }>();

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A field of a JSON object, or undefined. */
const field = (value: unknown, key: string): unknown =>
  isRecord(value) ? value[key] : undefined;

const text = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

/**
 * Ask the provider, its whole answer read within the timeout. One that can't be reached, or stalls,
 * is the provider's failure (the sign-in page says so), never this Worker's 500.
 */
async function ask(
  url: string,
  init: RequestInit | undefined,
): Promise<{ readonly response: Response; readonly body: string }> {
  try {
    const response = await fetch(url, {
      ...init,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    return { response, body: await response.text() };
  } catch (error) {
    throw new SignInError(
      "provider",
      new URL(url).host + " couldn't be reached: " + String(error),
    );
  }
}

async function getJson(url: string, init?: RequestInit): Promise<unknown> {
  const { response, body } = await ask(url, init);
  if (!response.ok)
    throw new SignInError(
      "provider",
      new URL(url).host + " answered " + String(response.status),
    );
  try {
    const value: unknown = JSON.parse(body);
    return value;
  } catch {
    throw new SignInError(
      "provider",
      new URL(url).host + " answered something that isn't JSON",
    );
  }
}

/** https, or http only where the issuer itself is loopback http (the local mock IdP). */
function endpointOk(url: unknown, issuer: string): url is string {
  if (typeof url !== "string") return false;
  try {
    const u = new URL(url);
    const i = new URL(issuer);
    return (
      u.protocol === "https:" ||
      (u.protocol === "http:" &&
        i.protocol === "http:" &&
        ["127.0.0.1", "localhost", "[::1]"].includes(i.hostname))
    );
  } catch {
    return false;
  }
}

/** The issuer's discovery document, cached an hour per isolate. */
async function discover(issuer: string, now: number): Promise<Discovery> {
  const hit = discoveries.get(issuer);
  if (hit !== undefined && now - hit.at < CACHE_MS) return hit.doc;
  const doc = await getJson(
    issuer.replace(/\/+$/, "") + "/.well-known/openid-configuration",
  );
  // Discovery §4.3: the document's issuer is exactly the one configured.
  if (field(doc, "issuer") !== issuer)
    throw new SignInError(
      "provider",
      "discovery names another issuer than " + issuer,
    );
  const endpoint = (key: string): string => {
    const url = field(doc, key);
    if (!endpointOk(url, issuer))
      throw new SignInError(
        "provider",
        "discovery's " + key + " is missing or not https",
      );
    return url;
  };
  const found: Discovery = {
    issuer,
    authorizationEndpoint: endpoint("authorization_endpoint"),
    tokenEndpoint: endpoint("token_endpoint"),
    jwksUri: endpoint("jwks_uri"),
  };
  discoveries.set(issuer, { at: now, doc: found });
  return found;
}

function toJwk(value: unknown): Jwk | undefined {
  const kty = text(field(value, "kty"));
  if (kty === undefined) return undefined;
  return {
    kty,
    use: text(field(value, "use")),
    alg: text(field(value, "alg")),
    kid: text(field(value, "kid")),
    n: text(field(value, "n")),
    e: text(field(value, "e")),
    crv: text(field(value, "crv")),
    x: text(field(value, "x")),
    y: text(field(value, "y")),
  };
}

async function jwks(
  uri: string,
  fresh: boolean,
  now: number,
): Promise<readonly Jwk[]> {
  const hit = jwksCache.get(uri);
  if (hit !== undefined && now - hit.at < (fresh ? REFRESH_MS : CACHE_MS))
    return hit.keys;
  const list = field(await getJson(uri), "keys");
  if (!Array.isArray(list))
    throw new SignInError("provider", "the JWKS has no keys");
  const members: unknown[] = list;
  const keys = members.flatMap((k) => toJwk(k) ?? []);
  jwksCache.set(uri, { at: now, keys });
  return keys;
}

/** Web Crypto's algorithm parameters, named from the functions that take them. */
type ImportAlg = Parameters<typeof crypto.subtle.importKey>[2];
type VerifyAlg = Parameters<typeof crypto.subtle.verify>[0];

/** The ID token signature algorithms accepted: never `none`, never HMAC. */
const ALGS: Readonly<
  Record<
    string,
    {
      readonly kty: string;
      readonly import: ImportAlg;
      readonly verify: VerifyAlg;
    }
  >
> = {
  RS256: {
    kty: "RSA",
    import: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    verify: { name: "RSASSA-PKCS1-v1_5" },
  },
  ES256: {
    kty: "EC",
    import: { name: "ECDSA", namedCurve: "P-256" },
    verify: { name: "ECDSA", hash: "SHA-256" },
  },
};

function decodePart(part: string): Readonly<Record<string, unknown>> {
  const bytes = unb64url(part);
  if (bytes === undefined)
    throw new SignInError("token", "the ID token isn't base64url");
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (isRecord(value)) return value;
  } catch {
    // not JSON: refused below
  }
  throw new SignInError("token", "the ID token isn't JSON");
}

/** A JWKS member's use or alg as an IdP may send it: absent or "" counts as none given. */
const unset = (value: string | undefined): boolean =>
  value === undefined || value === "";

async function verifies(
  jwk: Jwk,
  alg: (typeof ALGS)[string],
  signature: Uint8Array<ArrayBuffer>,
  data: Uint8Array<ArrayBuffer>,
): Promise<boolean> {
  try {
    const key = await crypto.subtle.importKey(
      "jwk",
      {
        kty: jwk.kty,
        ...(jwk.n === undefined ? {} : { n: jwk.n }),
        ...(jwk.e === undefined ? {} : { e: jwk.e }),
        ...(jwk.crv === undefined ? {} : { crv: jwk.crv }),
        ...(jwk.x === undefined ? {} : { x: jwk.x }),
        ...(jwk.y === undefined ? {} : { y: jwk.y }),
        ext: true,
      },
      alg.import,
      false,
      ["verify"],
    );
    return await crypto.subtle.verify(alg.verify, key, signature, data);
  } catch {
    // a key that won't import: the next one is tried
    return false;
  }
}

/** What an ID token is checked against. */
interface IdTokenCheck {
  readonly issuer: string;
  readonly jwksUri: string;
  readonly clientId: string;
  readonly nonce: string;
  readonly now: number;
}

/**
 * Verify an ID token (Core §3.1.3.7): its signature by a key in the issuer's JWKS (RS256 or ES256),
 * iss, aud (and azp when there are several audiences), exp, iat, nbf and the nonce sent. Its claims.
 */
async function verifyIdToken(
  idToken: string,
  check: IdTokenCheck,
): Promise<Readonly<Record<string, unknown>>> {
  const [head, body, signature, ...more] = idToken.split(".");
  if (
    head === undefined ||
    body === undefined ||
    signature === undefined ||
    more.length > 0
  )
    throw new SignInError("token", "the ID token isn't a JWS");
  const header = decodePart(head);
  const claims = decodePart(body);
  // A critical extension not understood means the token mustn't be accepted (RFC 7515 §4.1.11).
  if (header["crit"] !== undefined)
    throw new SignInError("token", "the ID token has critical extensions");
  const algName = text(header["alg"]) ?? "";
  const alg = Object.hasOwn(ALGS, algName) ? ALGS[algName] : undefined;
  if (alg === undefined)
    throw new SignInError(
      "token",
      "the ID token's algorithm " + algName + " isn't accepted",
    );
  const sig = unb64url(signature);
  if (sig === undefined)
    throw new SignInError("token", "the ID token's signature isn't base64url");
  const kid = text(header["kid"]);
  const pick = (keys: readonly Jwk[]): Jwk[] =>
    keys.filter(
      (k) =>
        k.kty === alg.kty &&
        (unset(k.use) || k.use === "sig") &&
        (unset(k.alg) || k.alg === algName) &&
        (kid === undefined || k.kid === kid),
    );
  let candidates = pick(await jwks(check.jwksUri, false, check.now));
  if (candidates.length === 0)
    candidates = pick(await jwks(check.jwksUri, true, check.now));
  if (candidates.length === 0)
    throw new SignInError("token", "no key in the issuer's JWKS matches");
  const data = new TextEncoder().encode(head + "." + body);
  let ok = false;
  for (const jwk of candidates.slice(0, MAX_CANDIDATES))
    if (await verifies(jwk, alg, sig, data)) {
      ok = true;
      break;
    }
  if (!ok)
    throw new SignInError("token", "the ID token's signature doesn't verify");

  const now = Math.floor(check.now / 1000);
  // Google documents both forms of its issuer.
  const issuers =
    check.issuer === GOOGLE_ISSUER
      ? [GOOGLE_ISSUER, "accounts.google.com"]
      : [check.issuer];
  const iss = text(claims["iss"]);
  if (iss === undefined || !issuers.includes(iss))
    throw new SignInError("token", "the ID token is from another issuer");
  const rawAud = claims["aud"];
  const aud: unknown[] = Array.isArray(rawAud) ? rawAud : [rawAud];
  if (!aud.includes(check.clientId))
    throw new SignInError("token", "the ID token isn't for this client");
  const azp = claims["azp"];
  if ((aud.length > 1 || azp !== undefined) && azp !== check.clientId)
    throw new SignInError("token", "the ID token's azp isn't this client");
  const { exp, iat, nbf, nonce, sub } = claims;
  if (typeof exp !== "number" || exp + SKEW_S <= now)
    throw new SignInError("expired", "the ID token has expired");
  if (typeof iat !== "number" || iat - SKEW_S > now)
    throw new SignInError("token", "the ID token was issued in the future");
  if (typeof nbf === "number" && nbf - SKEW_S > now)
    throw new SignInError("token", "the ID token isn't valid yet");
  if (typeof nonce !== "string" || nonce !== check.nonce)
    throw new SignInError("nonce", "the ID token's nonce isn't the one sent");
  if (typeof sub !== "string" || sub === "" || sub.length > 255)
    throw new SignInError("token", "the ID token has no subject");
  return claims;
}

/** What a start sends the provider. */
interface AuthorizeParams {
  readonly redirectUri: string;
  readonly state: string;
  readonly nonce: string;
  readonly challenge: string;
  readonly now: number;
}

/** Where to send the browser to sign in. */
async function authorizeUrl(
  provider: Provider,
  params: AuthorizeParams,
): Promise<string> {
  const url = new URL(
    provider.kind === "github"
      ? provider.web + "/login/oauth/authorize"
      : (await discover(provider.issuer, params.now)).authorizationEndpoint,
  );
  const q = url.searchParams;
  q.set("client_id", provider.clientId);
  q.set("redirect_uri", params.redirectUri);
  q.set("state", params.state);
  q.set("code_challenge", params.challenge);
  q.set("code_challenge_method", "S256");
  if (provider.kind === "github") {
    // read:user and user:email: the profile and the verified email addresses, nothing else.
    q.set("scope", "read:user user:email");
    q.set("allow_signup", "true");
  } else {
    q.set("response_type", "code");
    q.set("scope", "openid email profile");
    q.set("nonce", params.nonce);
  }
  return url.toString();
}

/** What a callback brings back from the provider. */
interface CallbackParams {
  readonly code: string;
  readonly redirectUri: string;
  readonly verifier: string;
  readonly nonce: string;
  readonly now: number;
}

async function exchange(
  url: string,
  provider: Provider,
  params: CallbackParams,
): Promise<unknown> {
  const { response, body } = await ask(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: params.code,
      redirect_uri: params.redirectUri,
      client_id: provider.clientId,
      client_secret: provider.clientSecret,
      code_verifier: params.verifier,
    }),
  });
  let value: unknown = null;
  try {
    value = JSON.parse(body);
  } catch {
    // not JSON: refused below
  }
  // GitHub answers 200 with {error} for a bad or used code.
  const error = text(field(value, "error"));
  if (!response.ok || error !== undefined)
    throw new SignInError(
      "code",
      "the provider refused the code (" +
        (error ?? String(response.status)) +
        ")",
    );
  return value;
}

/** Plain ASCII addresses only: no Unicode lookalike may match a domain or an invite. */
const ASCII_EMAIL = /^[\x21-\x7e]+@[\x21-\x7e]+$/;

const localPart = (email: string | null): string =>
  email === null ? "" : email.slice(0, email.indexOf("@"));

const firstNonEmpty = (...values: string[]): string =>
  values.find((v) => v !== "") ?? "";

/** Finish an OIDC sign-in: exchange the code, verify the ID token. */
async function oidcCallback(
  provider: Extract<Provider, { kind: "oidc" }>,
  params: CallbackParams,
): Promise<SignInOps.External> {
  const doc = await discover(provider.issuer, params.now);
  const token = await exchange(doc.tokenEndpoint, provider, params);
  const idToken = text(field(token, "id_token"));
  if (idToken === undefined)
    throw new SignInError("token", "the provider sent no ID token");
  const claims = await verifyIdToken(idToken, {
    issuer: doc.issuer,
    jwksUri: doc.jwksUri,
    clientId: provider.clientId,
    nonce: params.nonce,
    now: params.now,
  });
  const rawEmail = text(claims["email"]);
  const raw = rawEmail === undefined ? null : rawEmail.trim().toLowerCase();
  // Only an address the provider says it verified counts (a string "true" too: some IdPs send one).
  const said = claims["email_verified"];
  let verified =
    raw !== null && ASCII_EMAIL.test(raw) && (said === true || said === "true");
  // Google: an address at a company's domain proves membership only when that company's Workspace
  // manages the account (`hd`). A personal Google account registered with alice@corp.example is
  // "verified" but says nothing about being at corp.example now.
  if (verified && raw !== null && provider.provider === "google") {
    const domain = raw.slice(raw.lastIndexOf("@") + 1);
    verified =
      domain === "gmail.com" ||
      domain === "googlemail.com" ||
      claims["hd"] === domain;
  }
  const email = verified ? raw : null;
  const name = text(claims["name"]) ?? "";
  const preferred = (text(claims["preferred_username"]) ?? "").replace(
    /@.*$/,
    "",
  );
  return {
    provider: provider.provider,
    issuer: doc.issuer,
    subject: text(claims["sub"]) ?? "",
    email,
    emails: email === null ? [] : [email],
    name,
    suggest: firstNonEmpty(preferred, localPart(email), name),
  };
}

/** Finish a GitHub sign-in: exchange the code, read the user and their verified addresses. */
async function githubCallback(
  provider: Extract<Provider, { kind: "github" }>,
  params: CallbackParams,
): Promise<SignInOps.External> {
  const token = await exchange(
    provider.web + "/login/oauth/access_token",
    provider,
    params,
  );
  const accessToken = text(field(token, "access_token"));
  if (accessToken === undefined)
    throw new SignInError("token", "GitHub sent no access token");
  const headers = {
    Authorization: "Bearer " + accessToken,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "githost-signin",
  };
  const [user, emails] = await Promise.all([
    getJson(provider.api + "/user", { headers }),
    getJson(provider.api + "/user/emails", { headers }),
  ]);
  const id = field(user, "id");
  if (typeof id !== "number" && typeof id !== "string")
    throw new SignInError("provider", "GitHub's user has no id");
  const listed: unknown[] = Array.isArray(emails) ? emails : [];
  const ok = listed.flatMap((e) => {
    const address = text(field(e, "email"));
    return address !== undefined &&
      field(e, "verified") === true &&
      ASCII_EMAIL.test(address)
      ? [
          {
            email: address.toLowerCase(),
            primary: field(e, "primary") === true,
          },
        ]
      : [];
  });
  const email = ok.find((e) => e.primary)?.email ?? ok[0]?.email ?? null;
  return {
    provider: "github",
    issuer: provider.web,
    subject: String(id),
    email,
    emails: [...new Set(ok.map((e) => e.email))].slice(0, 20),
    name: text(field(user, "name")) ?? "",
    suggest: text(field(user, "login")) ?? localPart(email),
  };
}

/** Finish a sign-in at whichever provider it is. */
async function finish(
  provider: Provider,
  params: CallbackParams,
): Promise<SignInOps.External> {
  return provider.kind === "github"
    ? await githubCallback(provider, params)
    : await oidcCallback(provider, params);
}

export type { AuthorizeParams, CallbackParams };
export { SignInError, authorizeUrl, finish, verifyIdToken };
