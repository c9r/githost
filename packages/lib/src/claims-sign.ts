// Signing claims (claims.ts): the one copy of the signing code, for every Worker that signs. A
// subpath of its own, so each Worker's lint confines importing it to its sender modules
// (apps/gateway: auth/claims-mint.ts and auth/service-claims.ts, .oxlintrc.json). Which issuer a
// Worker signs as is fixed by the key it holds: the verifier checks the signature against the key
// the payload's `iss` and `kid` name, so a Worker that sets another issuer's name signs a seal no
// one opens.
//
// A Worker's key is its CLAIMS_SIGNING_KEY secret, `{"iss": "<issuer>", "jwk": {kty: "OKP", crv:
// "Ed25519", d, x, kid}}`: the issuer rides with the key, so the two can't be configured apart.
// Cloudflare's Web Crypto imports Ed25519 private keys as JWK or PKCS8, not raw
// (developers.cloudflare.com/workers/runtime-apis/web-crypto).
import { utf8Length } from "./bytes.ts";
import {
  type Claims,
  CLAIMS_KID,
  formatSeal,
  type IssuerName,
  isIssuerName,
  type Key,
  lifetimeOf,
  MAX_CLAIMS_CHAIN,
  MAX_CLAIMS_NAME,
  MAX_CLAIMS_QUEUES,
  MAX_LOGIN,
  MAX_SEAL_AUD,
  MAX_SEAL_AUD_NAME,
  MAX_SEAL_BYTES,
  MAX_TOKEN_PATH_BYTES,
  MAX_TOKEN_PATHS,
  MAX_TOKEN_REF_BYTES,
  MAX_TOKEN_REFS,
  MAX_TOKEN_REPOS,
  mayState,
  type Principal,
  type SealPayload,
  sealSigningInput,
  type Token,
  TOKEN_SCOPES,
} from "./claims.ts";
import { HttpError } from "./http-error.ts";

/** A Worker's signing key, imported: the issuer it signs as, the key's id and the private key. */
interface ClaimsSigningKey {
  readonly iss: IssuerName;
  readonly kid: string;
  readonly key: Key;
}

/** A signing the caller got wrong: a bug in the signing Worker, so a 500 that names it in the log. */
function badClaims(message: string): HttpError {
  return new HttpError({ status: 500, type: "bad-claims", message });
}

/** A key that can't be read: every signing fails closed with a 500 that names it. */
function badKey(message: string): HttpError {
  return new HttpError({ status: 500, type: "claims-config", message });
}

/**
 * Whether `text` has a character creation refuses: a control character (DEL included) or half a
 * surrogate pair. JSON writes all but DEL as a 6-byte escape, past what MAX_SEAL_BYTES allows per
 * byte; DEL is refused with them so a seal never names what creation wouldn't make.
 */
function hasLongEscape(text: string): boolean {
  if (/\p{Cs}/u.test(text)) return true;
  for (let i = 0; i < text.length; i++)
    if (text.charCodeAt(i) < 0x20 || text.charCodeAt(i) === 0x7f) return true;
  return false;
}

/** Whether the name `text` is within what MAX_SEAL_BYTES assumes of it: at most `max` UTF-16 units, no long escape. */
function withinBound(text: string, max: number): boolean {
  return text.length <= max && !hasLongEscape(text);
}

/**
 * Whether a token's ref or path `text` is within what MAX_SEAL_BYTES assumes of it: at most `max`
 * UTF-8 bytes, counted as creation counts them, and no long escape. A row stored before creation
 * counted bytes may hold a longer one; it is refused here, never cut, so its seal never names a
 * wider token or outgrows the bound.
 */
function withinByteBound(text: string, max: number): boolean {
  return utf8Length(text) <= max && !hasLongEscape(text);
}

/** Why `token` is over its caps (claims.ts MAX_TOKEN_*, TOKEN_SCOPES), or undefined. */
function tokenOverCaps(token: Token): string | undefined {
  if (!withinBound(token.id, MAX_CLAIMS_NAME))
    return "a token's id is over " + String(MAX_CLAIMS_NAME) + " characters";
  for (const name of Object.keys(token.scopes))
    if (!TOKEN_SCOPES.includes(name))
      return "a token's scope " + JSON.stringify(name) + " isn't a permission";
  if (token.repos !== "all" && token.repos.length > MAX_TOKEN_REPOS)
    return "a token names at most " + String(MAX_TOKEN_REPOS) + " repositories";
  if (token.refs !== null && token.refs.length > MAX_TOKEN_REFS)
    return "a token names at most " + String(MAX_TOKEN_REFS) + " ref patterns";
  if (token.paths !== null && token.paths.length > MAX_TOKEN_PATHS)
    return "a token names at most " + String(MAX_TOKEN_PATHS) + " paths";
  if (
    token.refs !== null &&
    token.refs.some((ref) => !withinByteBound(ref, MAX_TOKEN_REF_BYTES))
  )
    return (
      "a token's ref patterns are " +
      String(MAX_TOKEN_REF_BYTES) +
      " bytes of UTF-8 text at most"
    );
  if (
    token.paths !== null &&
    token.paths.some((path) => !withinByteBound(path, MAX_TOKEN_PATH_BYTES))
  )
    return (
      "a token's paths are " +
      String(MAX_TOKEN_PATH_BYTES) +
      " bytes of UTF-8 text at most"
    );
  return undefined;
}

/** Why `principal` can't be sealed, or undefined. */
function principalRefusal(principal: Principal): string | undefined {
  if (!withinBound(principal.login, MAX_LOGIN))
    return "a seal's login is over " + String(MAX_LOGIN) + " characters";
  if (
    principal.session !== undefined &&
    !withinBound(principal.session, MAX_CLAIMS_NAME)
  )
    return (
      "a seal's session is over " + String(MAX_CLAIMS_NAME) + " characters"
    );
  if (principal.chain.length > MAX_CLAIMS_CHAIN)
    return "a seal's chain names at most " + String(MAX_CLAIMS_CHAIN);
  // Site admin rides only on a person's full credential: a session or a full-access token.
  if (
    principal.siteAdmin &&
    (principal.kind !== "user" || principal.token !== null)
  )
    return "siteAdmin is a user's with a full credential only";
  return principal.token === null ? undefined : tokenOverCaps(principal.token);
}

/** Why `sub` can't be sealed, or undefined. */
function claimsRefusal(sub: Claims): string | undefined {
  switch (sub.kind) {
    case "user":
    case "agent":
    case "connector":
      return principalRefusal(sub);
    case "runner":
      return sub.queues.length > MAX_CLAIMS_QUEUES
        ? "a seal's queues are at most " + String(MAX_CLAIMS_QUEUES)
        : undefined;
    case "job":
    case "service":
      return undefined;
  }
}

/** Why `payload` can't be signed at `now`, or undefined. */
function payloadRefusal(payload: SealPayload, now: number): string | undefined {
  const { iss, kid, sub, aud, exp, rid } = payload;
  if (!mayState(iss, sub))
    return iss + " may not state " + sub.kind + " claims";
  if (!CLAIMS_KID.test(kid))
    return "a seal's kid isn't 1 to 64 of A-Z, a-z, 0-9, ., _ and -";
  if (aud.length === 0 || aud.length > MAX_SEAL_AUD)
    return "a seal's aud names 1 to " + String(MAX_SEAL_AUD) + " objects";
  for (const name of aud)
    if (name === "" || !withinBound(name, MAX_SEAL_AUD_NAME))
      return "aud " + JSON.stringify(name) + " isn't an object's name";
  if (!withinBound(rid, MAX_CLAIMS_NAME))
    return "a seal's rid is over " + String(MAX_CLAIMS_NAME) + " characters";
  if (!Number.isSafeInteger(exp) || exp - lifetimeOf(sub) > now)
    return "a seal's exp is past its kind's lifetime";
  return claimsRefusal(sub);
}

/**
 * The seal of `payload`, signed with `key` (the issuer's own, as `payload.iss` and `payload.kid`
 * name it). Refused (HttpError 500 `bad-claims`): claims the issuer may not state (claims.ts
 * KIND_ISSUERS), an aud that isn't 1 to MAX_SEAL_AUD names, a name (login, token id, session, rid,
 * kid) over its length, a token's ref or path over its UTF-8 bytes (a row stored before creation
 * counted bytes, too), a chain over MAX_CLAIMS_CHAIN, queues over MAX_CLAIMS_QUEUES, a token over
 * its caps, siteAdmin on anything but a user's full credential, an `exp` further than its kind's
 * lifetime from this isolate's clock, or a seal over MAX_SEAL_BYTES. Over a cap is refused, not
 * cut: a cut chain would name a different chain.
 */
async function signClaims(payload: SealPayload, key: Key): Promise<string> {
  const why = payloadRefusal(payload, Date.now());
  if (why !== undefined) throw badClaims(why);
  const input = sealSigningInput(payload);
  const signature = new Uint8Array(
    await crypto.subtle.sign("Ed25519", key, input.bytes),
  );
  const seal = formatSeal(input.encoded, signature);
  if (seal.length > MAX_SEAL_BYTES)
    throw badClaims("a seal is over " + String(MAX_SEAL_BYTES) + " bytes");
  return seal;
}

const imported = new Map<string, Promise<ClaimsSigningKey>>();

/** `value` as a record, or undefined. */
function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : undefined;
}

/**
 * The signing key in `json`, a CLAIMS_SIGNING_KEY secret: `{"iss", "jwk": {kty: "OKP", crv:
 * "Ed25519", d, x, kid}}`. Cached per json string, set before the first await so concurrent first
 * calls share one import; a failure (HttpError 500 `claims-config`) isn't kept.
 */
function importSigningKey(json: string): Promise<ClaimsSigningKey> {
  const cached = imported.get(json);
  if (cached !== undefined) return cached;
  const promise = (async () => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(json);
    } catch {
      throw badKey("The signing key isn't JSON");
    }
    const wrapper = recordOf(parsed);
    const jwk = recordOf(wrapper?.jwk);
    const iss = wrapper?.iss;
    if (!isIssuerName(iss)) throw badKey("The signing key names no issuer");
    if (
      jwk === undefined ||
      jwk.kty !== "OKP" ||
      jwk.crv !== "Ed25519" ||
      typeof jwk.d !== "string" ||
      typeof jwk.x !== "string" ||
      typeof jwk.kid !== "string" ||
      !CLAIMS_KID.test(jwk.kid)
    )
      throw badKey("The signing key isn't an Ed25519 JWK with a kid");
    const key = await crypto.subtle.importKey(
      "jwk",
      { kty: "OKP", crv: "Ed25519", d: jwk.d, x: jwk.x },
      { name: "Ed25519" },
      false,
      ["sign"],
    );
    return { iss, kid: jwk.kid, key };
  })();
  imported.set(json, promise);
  void promise.catch(() => imported.delete(json));
  return promise;
}

export type { ClaimsSigningKey as SigningKey };
export { importSigningKey, signClaims };
