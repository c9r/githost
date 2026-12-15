// Minting a claims seal (auth/claims.ts). A principal's, a job's and a runner's seals are minted
// only by the Account Domain's verify routes and runner verify (src/runner/), after they verify
// the raw token; service claims only through auth/service-claims.ts. .oxlintrc.json lets only
// those import this module, and test/claims.test.ts fails if another does.
import type { CryptoKey } from "@cloudflare/workers-types";
import { MAX_LOGIN } from "../accounts/names";
import { OBJECT_NAME } from "../env";
import { HttpError } from "../util/http-error";
import { utf8Length } from "../util/utf8";
import { b64url } from "./b64url";
import {
  CLAIMS_MS,
  MAX_CLAIMS_CHAIN,
  MAX_CLAIMS_NAME,
  MAX_CLAIMS_QUEUES,
  MAX_SEAL_AUD,
  MAX_SEAL_BYTES,
  MAX_TOKEN_PATH_BYTES,
  MAX_TOKEN_PATHS,
  MAX_TOKEN_REF_BYTES,
  MAX_TOKEN_REFS,
  MAX_TOKEN_REPOS,
  type MintParams,
  type Principal,
  SEAL_PREFIX,
  type Seal,
  type SecretEnv,
  type Token,
  TOKEN_SCOPES,
} from "./claims";
import { claimsKeys } from "./claims-keys";

const encoder = new TextEncoder();

/** JSON with each object's keys sorted: one byte string per value, whoever built the object. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value))
    return "[" + value.map((item) => canonicalJson(item)).join(",") + "]";
  if (typeof value === "object" && value !== null) {
    const entries: [string, unknown][] = Object.entries(value);
    return (
      "{" +
      entries
        .filter(([, item]) => item !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, item]) => JSON.stringify(key) + ":" + canonicalJson(item))
        .join(",") +
      "}"
    );
  }
  return JSON.stringify(value);
}

/** A mint the caller got wrong: a bug in the minting Domain, so a 500 that names it in the log. */
function badMint(message: string): HttpError {
  return new HttpError({ status: 500, type: "bad-claims", message });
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

/** Why `token` is over its caps (auth/claims.ts MAX_TOKEN_*, TOKEN_SCOPES), or null. */
function tokenOverCaps(token: Token): string | null {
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
  return null;
}

/** Why `principal` can't be sealed, or null. */
function principalRefusal(principal: Principal): string | null {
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
  return principal.token === null ? null : tokenOverCaps(principal.token);
}

/**
 * A seal of `sub` for the objects `aud` names, signed with the first of `keys`: mintClaims with
 * the keys given, so a test can mint under a rotation's other slot. `exp` is this isolate's clock
 * plus CLAIMS_MS; no caller sets it, so none can extend a seal. Refused (HttpError 500
 * bad-claims): an aud that isn't 1 to MAX_SEAL_AUD object names (env.ts OBJECT_NAME), a name
 * (login, token id, session, rid) over its length, a token's ref or path over its UTF-8 bytes
 * (a row stored before creation counted bytes, too), a chain over
 * MAX_CLAIMS_CHAIN, queues over MAX_CLAIMS_QUEUES, a token over its caps, siteAdmin on
 * anything but a user's full credential, or a seal over MAX_SEAL_BYTES. Over a cap is refused,
 * not cut: a cut chain would name a different chain.
 */
async function mintClaimsWith(
  keys: readonly CryptoKey[],
  params: MintParams,
): Promise<string> {
  const { sub, aud, rid } = params;
  const key = keys[0];
  if (key === undefined) throw badMint("no key to mint a seal with");
  if (aud.length === 0 || aud.length > MAX_SEAL_AUD)
    throw badMint(
      "a seal's aud names 1 to " + String(MAX_SEAL_AUD) + " objects",
    );
  if (!withinBound(rid, MAX_CLAIMS_NAME))
    throw badMint(
      "a seal's rid is over " + String(MAX_CLAIMS_NAME) + " characters",
    );
  for (const name of aud)
    if (!OBJECT_NAME.test(name))
      throw badMint("aud " + JSON.stringify(name) + " isn't an object's name");
  if (sub.kind === "user" || sub.kind === "agent" || sub.kind === "connector") {
    const why = principalRefusal(sub);
    if (why !== null) throw badMint(why);
  }
  if (sub.kind === "runner" && sub.queues.length > MAX_CLAIMS_QUEUES)
    throw badMint("a seal's queues are at most " + String(MAX_CLAIMS_QUEUES));
  const seal: Seal = {
    v: 1,
    claims: sub,
    aud: [...aud],
    exp: Date.now() + CLAIMS_MS,
    rid,
  };
  const body = SEAL_PREFIX + b64url(encoder.encode(canonicalJson(seal)));
  const mac = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, encoder.encode(body)),
  );
  const value = body + "." + b64url(mac);
  if (value.length > MAX_SEAL_BYTES)
    throw badMint("a seal is over " + String(MAX_SEAL_BYTES) + " bytes");
  return value;
}

/** A seal of `params.sub` for the objects `params.aud` names (env.ts helpers), good for CLAIMS_MS. */
async function mintClaims(env: SecretEnv, params: MintParams): Promise<string> {
  return await mintClaimsWith(await claimsKeys(env), params);
}

export { mintClaims, mintClaimsWith };
