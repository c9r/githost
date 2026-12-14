// The verify side of the claims seal (auth/claims.ts): a Domain's endpoint handlers call
// getAuthClaims for the caller's claims, and the gateway's public entry calls refuseOutsideSeal so
// no outside request carries one in. Opening is pure: no calls and no Domain state, so what
// interleaves at its crypto awaits can't change its answer.
import { cookie, HOST_SESSION_COOKIE, SESSION_COOKIE } from "./credentials";
import { HttpError } from "../util/http-error";
import { unb64url } from "./b64url";
import {
  type Claims,
  CLAIMS_MS,
  CLAIMS_SKEW_MS,
  type Job,
  MAX_CLAIMS_CHAIN,
  MAX_CLAIMS_QUEUES,
  MAX_SEAL_AUD,
  MAX_SEAL_BYTES,
  MAX_TOKEN_PATHS,
  MAX_TOKEN_REFS,
  MAX_TOKEN_REPOS,
  type Principal,
  type PrincipalKind,
  type Runner,
  SEAL_PREFIX,
  type Seal,
  type SecretEnv,
  type Service,
  type Token,
  TOKEN_SCOPES,
} from "./claims";
import { claimsKeys } from "./claims-keys";
import { capPerms } from "./jobtoken";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** A refused seal: 401 with `type` saying why, so the caller's log does. */
function refused(type: string, message: string): HttpError {
  return new HttpError({ status: 401, type, message });
}

/** Whether `token` is a seal rather than a raw token (auth/claims.ts SEAL_PREFIX). */
function isSeal(token: string): boolean {
  return token.startsWith(SEAL_PREFIX);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isIds(value: unknown): value is number[] {
  return Array.isArray(value) && value.every((item) => isId(item));
}

function isStrings(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === "string")
  );
}

function isName(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

function parseScopes(
  value: unknown,
): Record<string, "read" | "write"> | undefined {
  if (!isRecord(value)) return undefined;
  const scopes: Record<string, "read" | "write"> = {};
  for (const [name, level] of Object.entries(value)) {
    if (!TOKEN_SCOPES.includes(name)) return undefined;
    if (level !== "read" && level !== "write") return undefined;
    scopes[name] = level;
  }
  return scopes;
}

/** A narrowing list: null (none) or at most `cap` strings; undefined for anything else, absent included. */
function parseNarrowing(
  value: unknown,
  cap: number,
): string[] | null | undefined {
  if (value === null) return null;
  return isStrings(value) && value.length <= cap ? value : undefined;
}

/** A token's limits, every field present: one missing is a seal that doesn't open, not a wider token. */
function parseToken(value: unknown): Token | undefined {
  if (!isRecord(value) || !isName(value.id)) return undefined;
  const scopes = parseScopes(value.scopes);
  const repos =
    value.repos === "all" ||
    (isIds(value.repos) && value.repos.length <= MAX_TOKEN_REPOS)
      ? value.repos
      : undefined;
  const refs = parseNarrowing(value.refs, MAX_TOKEN_REFS);
  const paths = parseNarrowing(value.paths, MAX_TOKEN_PATHS);
  if (
    scopes === undefined ||
    repos === undefined ||
    refs === undefined ||
    paths === undefined
  )
    return undefined;
  return { id: value.id, scopes, repos, refs, paths };
}

function parsePrincipal(
  value: Record<string, unknown>,
  kind: PrincipalKind,
): Principal | undefined {
  const token = value.token === null ? null : parseToken(value.token);
  if (
    !isId(value.id) ||
    !isName(value.login) ||
    !(value.owner === null || isId(value.owner)) ||
    !isIds(value.chain) ||
    value.chain.length > MAX_CLAIMS_CHAIN ||
    token === undefined ||
    typeof value.siteAdmin !== "boolean" ||
    // As mintClaims refuses it: site admin on a user's full credential only.
    (value.siteAdmin && (kind !== "user" || token !== null)) ||
    !(value.session === undefined || isName(value.session))
  )
    return undefined;
  const principal: Principal = {
    kind,
    id: value.id,
    login: value.login,
    owner: value.owner,
    chain: value.chain,
    token,
    siteAdmin: value.siteAdmin,
  };
  return value.session === undefined
    ? principal
    : { ...principal, session: value.session };
}

function parseJob(value: Record<string, unknown>): Job | undefined {
  if (
    !isName(value.r) ||
    typeof value.repo !== "string" ||
    !isId(value.run) ||
    !isId(value.job) ||
    !isId(value.att)
  )
    return undefined;
  return {
    kind: "job",
    r: value.r,
    repo: value.repo,
    run: value.run,
    job: value.job,
    att: value.att,
    perms: capPerms(value.perms),
  };
}

function parseRunner(value: Record<string, unknown>): Runner | undefined {
  if (
    !isName(value.runner) ||
    !isId(value.owner) ||
    !isStrings(value.queues) ||
    value.queues.length > MAX_CLAIMS_QUEUES
  )
    return undefined;
  return {
    kind: "runner",
    runner: value.runner,
    owner: value.owner,
    queues: value.queues,
  };
}

function parseService(value: Record<string, unknown>): Service | undefined {
  if (
    !isName(value.from) ||
    !isName(value.purpose) ||
    !(value.for === null || isId(value.for))
  )
    return undefined;
  return {
    kind: "service",
    from: value.from,
    purpose: value.purpose,
    for: value.for,
  };
}

/** A signed payload's claims, if they have a kind's shape (another version's may not). */
function parseClaims(value: unknown): Claims | undefined {
  if (!isRecord(value)) return undefined;
  switch (value.kind) {
    case "user":
    case "agent":
    case "connector":
      return parsePrincipal(value, value.kind);
    case "job":
      return parseJob(value);
    case "runner":
      return parseRunner(value);
    case "service":
      return parseService(value);
    default:
      return undefined;
  }
}

/** A signed payload as a Seal, if it is one. */
function parseSeal(value: unknown): Seal | undefined {
  if (
    !isRecord(value) ||
    value.v !== 1 ||
    typeof value.exp !== "number" ||
    !Number.isSafeInteger(value.exp) ||
    typeof value.rid !== "string" ||
    !isStrings(value.aud) ||
    value.aud.length === 0 ||
    value.aud.length > MAX_SEAL_AUD
  )
    return undefined;
  const claims = parseClaims(value.claims);
  if (claims === undefined) return undefined;
  return { v: 1, claims, aud: value.aud, exp: value.exp, rid: value.rid };
}

/**
 * `seal` opened against `keys` for the object named `self`: its payload, or an HttpError 401 thrown
 * for an oversize, malformed, badly signed, expired, not-yet-valid or misaddressed seal. The
 * getAuthClaims step with the keys given, so a test can open under a rotation's other slot.
 */
async function openSealWith(
  keys: readonly CryptoKey[],
  seal: string,
  self: string,
): Promise<Seal> {
  if (seal.length > MAX_SEAL_BYTES)
    throw refused("seal-oversize", "The seal is over its size");
  const parts = seal.split(".");
  if (parts.length !== 3 || !isSeal(seal))
    throw refused("seal-malformed", "The seal isn't one");
  const body = unb64url(parts[1] ?? "");
  const mac = unb64url(parts[2] ?? "");
  if (body === undefined || mac === undefined)
    throw refused("seal-malformed", "The seal isn't one");
  const signed = encoder.encode(SEAL_PREFIX + (parts[1] ?? ""));
  let verified = false;
  // crypto.subtle.verify compares in constant time; one try per key in the rotation's slots.
  for (const key of keys) {
    if (await crypto.subtle.verify("HMAC", key, mac, signed)) {
      verified = true;
      break;
    }
  }
  if (!verified)
    throw refused("seal-signature", "The seal's signature doesn't verify");
  let payload: unknown;
  try {
    payload = JSON.parse(decoder.decode(body));
  } catch {
    throw refused("seal-malformed", "The seal's payload isn't JSON");
  }
  const opened = parseSeal(payload);
  if (opened === undefined)
    throw refused("seal-malformed", "The seal's payload isn't one");
  // Read after the awaits: the clock is the moment of the check.
  const now = Date.now();
  if (now > opened.exp + CLAIMS_SKEW_MS)
    throw refused("seal-expired", "The seal has expired");
  // Minted further ahead than the skew: a clock badly off, or an exp no mint would set.
  if (opened.exp - CLAIMS_MS > now + CLAIMS_SKEW_MS)
    throw refused("seal-early", "The seal isn't valid yet");
  if (!opened.aud.includes(self))
    throw refused("seal-audience", "The seal isn't addressed to " + self);
  return opened;
}

/**
 * The claims of `request`, for the object named `self` (its own name, from the env.ts helper that
 * named it). No Authorization: undefined, an anonymous caller. A Bearer seal: its claims, or an
 * HttpError 401 (openSealWith). Anything else, a raw token or another scheme: HttpError 401, since
 * only Account reads raw tokens, and a non-Account edge reading one as anonymous would turn a
 * forgotten seal into a public read.
 */
async function getAuthClaims(
  env: SecretEnv,
  request: Request,
  self: string,
): Promise<Claims | undefined> {
  const header = request.headers.get("Authorization");
  if (header === null) return undefined;
  const token = /^Bearer (.+)$/i.exec(header)?.[1]?.trim() ?? "";
  if (!isSeal(token))
    throw refused(
      "raw-token",
      "This edge takes a seal, never a raw token (Account verifies those)",
    );
  return (await openSealWith(await claimsKeys(env), token, self)).claims;
}

/** The raw tokens an outside request can present: Bearer or `token`, Basic's password, the session cookie. */
function presentedTokens(request: Request): string[] {
  const tokens: string[] = [];
  const header = request.headers.get("Authorization") ?? "";
  const bearer = /^(?:Bearer|token) (.+)$/i.exec(header)?.[1];
  if (bearer !== undefined) tokens.push(bearer.trim());
  const basic = /^Basic (.+)$/i.exec(header)?.[1];
  if (basic !== undefined) {
    try {
      const pair = atob(basic.trim());
      tokens.push(pair.slice(pair.indexOf(":") + 1));
    } catch {
      // A malformed Basic header carries no seal; auth/credentials.ts refuses it on its own.
    }
  }
  for (const name of [HOST_SESSION_COOKIE, SESSION_COOKIE]) {
    const value = cookie(request, name);
    if (value !== null) tokens.push(value);
  }
  return tokens;
}

/**
 * Throws HttpError 401 when an outside request presents a seal in any place a raw token goes. The
 * gateway's public entry calls it first: a seal is minted inside, for a Domain, and one arriving
 * from outside was taken from somewhere it shouldn't have been. The edges would refuse it at an
 * Account route anyway; the cookie and Basic forms are checked so no gateway path that forwards a
 * raw token as a DomainAccess token can hand one to a non-Account Domain.
 */
function refuseOutsideSeal(request: Request): void {
  if (presentedTokens(request).some((token) => isSeal(token)))
    throw refused("outside-seal", "A seal is never accepted from outside");
}

export { getAuthClaims, isSeal, openSealWith, refuseOutsideSeal };
