// The claims credential: how a Domain learns who is asking without a call (program
// projects/platform/notebooks/carrier.md, design/lib.md, system-design.md). A Worker that verified
// a caller signs a short-lived statement of who that is, the seal, for each Domain the request
// calls; the Domain's endpoint handlers open it with getAuthClaims, then compute the caller's
// authority from their own state.
//
//   Authorization: Bearer v2.<b64url(JSON payload)>.<b64url(Ed25519 signature over "v2." + b64url(payload))>
//   payload = { v: 2, iss, kid, sub: Claims, aud, exp, rid }
//
// Each signing Worker holds one Ed25519 private key and is the issuer it names (`iss`); every
// Worker holds every issuer's public keys (CLAIMS_ISSUERS). A verifier checks the signature against
// the key `iss` and `kid` name, so a Worker can sign only as itself: that is enforced by the key,
// not by lint. Which issuer may state which kind of claims is one table here (KIND_ISSUERS), checked
// on every open, never left to endpoints.
//
// Claims name identity and a token's limits, never a role on the target, visibility, plan or
// membership: those would go stale with no way to recall them. The rule to judge a new field by: a
// claim carries only what its issuer is the authority for (Principal.siteAdmin). Anonymous is no
// Authorization at all (getAuthClaims's undefined); there is no system kind.
//
// A seal is never stored: not in a queue message, alarm state, an outbox row or a log line. Queued
// work that acts for someone stores that principal's id as data; when its receiver calls another
// Domain, it signs service claims whose `for` names that id, and the target re-checks its own
// policy against it, so a principal revoked between enqueue and run loses the write.
//
// This module verifies and formats; it holds no key and signs nothing. Signing is claims-sign.ts,
// a subpath of its own so each Worker's lint can confine who imports it to its sender modules.
//
// Wire fields use null, not undefined, for "none" (`owner`, `token`, `for`): the payload is JSON,
// where an undefined member vanishes, and a fixed shape makes "this principal has no owner" a
// stated fact rather than a missing one.
import { b64url, unb64url } from "./bytes.ts";
import { HttpError } from "./http-error.ts";

// ---- What a token may name: the gateway's caps, kept here so signing and the bound share them ----

/** The longest login of any kind: an owned agent's, an acceptance-length owner, `/`, a name (apps/gateway accounts/names.ts scopedParts). */
const MAX_LOGIN = 100 + 1 + 39;
/** At most this many repositories in a grant (a token's limit; apps/gateway accounts/grant.ts). */
const MAX_GRANT_REPOS = 100;
/** At most this many ref patterns in a grant. */
const MAX_GRANT_REFS = 20;
/** Entries in one grant's `paths`, at most (the engine takes as many: pathgrant.rs ENTRIES). */
const MAX_GRANT_PATHS = 64;
/**
 * A path entry's length in UTF-8 bytes, at most: bytes, not characters, because a token carries its
 * paths in every seal and the seal's bound (MAX_SEAL_BYTES) is in bytes.
 */
const MAX_PATH = 400;
/** A ref pattern's length as written, in UTF-8 bytes, at most (bytes, as MAX_PATH). */
const MAX_PATTERN = 256;
/** What apps/gateway patterns.ts normalizePattern may put in front of a pattern. */
const PATTERN_SHORT_PREFIX = "refs/heads/";
/**
 * A pattern's length once normalized, in UTF-8 bytes, at most: what a token's `refs` stores and its
 * seal carries. The prefix is ASCII, a byte a character.
 */
const MAX_NORMALIZED_PATTERN = PATTERN_SHORT_PREFIX.length + MAX_PATTERN;
/** Fine-grained permission names a token may carry (GitHub's names). */
const TOKEN_PERMISSIONS = [
  "contents",
  "issues",
  "pull_requests",
  "checks",
  "actions",
  "secrets",
  "repository_hooks",
  "administration",
  "metadata",
] as const;
/** What a job token may carry: write at most; never secrets, repository_hooks, administration. */
const JOB_PERMISSIONS = [
  "contents",
  "issues",
  "pull_requests",
  "checks",
  "actions",
  "metadata",
] as const;
type JobPerm = (typeof JOB_PERMISSIONS)[number];
type JobPerms = Partial<Record<JobPerm, "read" | "write">>;

/** Keep only what a job token may carry. */
function capPerms(p: unknown): JobPerms {
  const out: JobPerms = {};
  if (p === null || typeof p !== "object" || Array.isArray(p)) return out;
  const given = new Map<string, unknown>(Object.entries(p));
  for (const k of JOB_PERMISSIONS) {
    const v = given.get(k);
    if (v === "read" || v === "write") out[k] = v;
  }
  return out;
}

// ---- Issuers, lifetimes and caps ----

/**
 * The Workers that hold a signing key (system-design.md; the router holds none). An issuer is a
 * Worker, because each Worker holds one key; a Domain is named in a service claim's `purpose`.
 */
const ISSUER_NAMES = [
  "auth",
  "repo",
  "api",
  "mcp",
  "web",
  "git",
  "engine",
] as const;
type IssuerName = (typeof ISSUER_NAMES)[number];

/** Claims kinds by who may state them: the three principal kinds are one row. */
type ClaimsKindRow = "principal" | "runner" | "job" | "service";

/**
 * Which issuer may state which claims (architect, 2026-12-14): a principal or a runner only auth,
 * which verifies raw tokens; a job only repo, whose credential a job token is (minted at dispatch,
 * with no call to auth); service claims any Worker, about itself. The one table: opening and
 * signing both read it.
 */
const KIND_ISSUERS: Readonly<Record<ClaimsKindRow, readonly IssuerName[]>> = {
  principal: ["auth"],
  runner: ["auth"],
  job: ["repo"],
  service: ISSUER_NAMES,
};

/** A seal's life: the request that signed it, and no longer. Principal, runner and service claims. */
const CLAIMS_MS = 60_000;
/**
 * A job's claims live for the job, not a request: at most as long as the gateway's job tokens live
 * today (apps/gateway/src/auth/jobtoken.ts MAX_JOB_TOKEN_MS, which ci/store.ts mints every job's
 * GITHUB_TOKEN for, whatever the job's timeout). plat-d1 sets the job's own timeout with the move
 * of job tokens to repo's key.
 */
const MAX_JOB_CLAIMS_MS = 24 * 3600_000;
/** Clock skew allowed between the isolate that signed a seal and the Domain that opens it. */
const CLAIMS_SKEW_MS = 5_000;
/** The most links of an agent's chain a seal names (as access() takes it). */
const MAX_CLAIMS_CHAIN = 8;
/** The most queues a runner's seal names (its registration's, capped at verify). */
const MAX_CLAIMS_QUEUES = 16;
/** The most objects one seal is addressed to (a `repo:` search names up to 5). */
const MAX_SEAL_AUD = 5;
/**
 * An object name's length, at most: the gateway's env.ts OBJECT_NAME, a letter and up to 14
 * digits, or a runner's 16 hex digits. ASCII.
 */
const MAX_SEAL_AUD_NAME = 16;
/**
 * A token's own caps, as its grant takes them: the most repositories, ref patterns and paths a
 * seal's token names. Over one is refused, never cut: a cut list would name a different token.
 */
const MAX_TOKEN_REPOS = MAX_GRANT_REPOS;
const MAX_TOKEN_REFS = MAX_GRANT_REFS;
const MAX_TOKEN_PATHS = MAX_GRANT_PATHS;
/** The permission names a token's scopes may hold, so at most this many. */
const TOKEN_SCOPES: readonly string[] = TOKEN_PERMISSIONS;
/**
 * A token's ref pattern, normalized, and a token's path entry, at most, in UTF-8 bytes
 * (bytes.ts utf8Length): creation, signing and this bound count the same way.
 */
const MAX_TOKEN_REF_BYTES = MAX_NORMALIZED_PATTERN;
const MAX_TOKEN_PATH_BYTES = MAX_PATH;
/** A seal's free-form names (a token's id, an agent's session, the signing request's rid), at most. */
const MAX_CLAIMS_NAME = 128;
/** A key's id within its issuer, at most, in characters of CLAIMS_KID. */
const MAX_CLAIMS_KID = 64;
/**
 * What a kid may be: config names it, and ASCII without JSON escapes keeps its share of
 * MAX_SEAL_BYTES a byte a character. Signing, and importing either key form, refuse another.
 */
const CLAIMS_KID = /^[A-Za-z0-9._-]{1,64}$/;
/** The longest issuer name. */
const MAX_ISSUER_NAME = Math.max(...ISSUER_NAMES.map((name) => name.length));

/** The wire version this code signs and opens. Another is refused (claims-version), never guessed. */
const SEAL_VERSION = 2;
/**
 * What starts every seal of this version. Every seal starts `v<digits>.`, and no raw githost token
 * can: tokens are `gh<k>_…` (accounts/tokens.ts: ghp_, gho_, ghu_, ghr_, ghc_, gha_), a job's `ghs_…`
 * (auth/jobtoken.ts), a dispatch token's `ghr_…` (ci/dispatchtoken.ts) and a runner's `ghn_…`
 * (runners/runner-api.ts), all `gh`. So an edge tells a seal from a raw token by its first bytes.
 */
const SEAL_PREFIX = "v2.";
/** Any version's prefix: what makes a token a seal at all. */
const ANY_SEAL_PREFIX = /^v[0-9]+\./;
/** An Ed25519 signature's bytes. */
const SIGNATURE_BYTES = 64;

/**
 * JSON bytes per UTF-16 unit of a name (login, token id, session, rid, object name), at most: a BMP
 * character is 3 bytes of UTF-8 (a pair is 4 for 2 units), `"` and `\` are 2. JSON's 6-byte
 * `\uXXXX` escapes go only to control characters and half surrogate pairs, which signing refuses
 * (claims-sign.ts).
 */
const JSON_UNIT = 3;
/**
 * JSON bytes per UTF-8 byte of a token's ref or path, at most: a multi-byte character's bytes are
 * as many bytes of JSON, and `"` (which refs and paths may hold) and `\` are written with a
 * backslash, 2 for 1. JSON's 6-byte `\uXXXX` escapes go only to control characters and half
 * surrogate pairs, which creation and signing refuse.
 */
const JSON_PER_BYTE = 2;
/** A string list item's quotes and comma. */
const JSON_ITEM = 3;
/** A positive safe integer's digits, at most (Number.MAX_SAFE_INTEGER), with its comma. */
const JSON_ID = 16 + 1;
/** JSON bytes of a list of `count` strings of `units` UTF-16 units each, at most. */
const jsonStrings = (count: number, units: number): number =>
  count * (units * JSON_UNIT + JSON_ITEM);
/** JSON bytes of a list of `count` strings of `bytes` UTF-8 bytes each, at most. */
const jsonByteStrings = (count: number, bytes: number): number =>
  count * (bytes * JSON_PER_BYTE + JSON_ITEM);

/** The longest seal's JSON payload: a principal's, with a token at every cap. */
const MAX_SEAL_JSON =
  // token.paths: every path at its longest, in bytes.
  jsonByteStrings(MAX_TOKEN_PATHS, MAX_TOKEN_PATH_BYTES) +
  // token.refs: every ref pattern at its longest, normalized, in bytes.
  jsonByteStrings(MAX_TOKEN_REFS, MAX_TOKEN_REF_BYTES) +
  // token.repos: every repository id at its longest.
  MAX_TOKEN_REPOS * JSON_ID +
  // token.scopes: every permission, each `"name":"write",`.
  TOKEN_SCOPES.reduce(
    (sum, name) => sum + name.length + '"":"write",'.length,
    0,
  ) +
  // chain: every link at its longest.
  MAX_CLAIMS_CHAIN * JSON_ID +
  // login: the longest of any kind. Its pattern makes it ASCII, but signing checks only its length.
  jsonStrings(1, MAX_LOGIN) +
  // token.id, session and rid.
  jsonStrings(3, MAX_CLAIMS_NAME) +
  // aud: every object name at its longest.
  jsonStrings(MAX_SEAL_AUD, MAX_SEAL_AUD_NAME) +
  // iss and kid: ASCII without escapes (ISSUER_NAMES, CLAIMS_KID), a byte a character.
  MAX_ISSUER_NAME +
  JSON_ITEM +
  MAX_CLAIMS_KID +
  JSON_ITEM +
  // id, owner and exp.
  3 * JSON_ID +
  // Every key, brace, bracket and colon, `v`, the kind's name and siteAdmin's `false`: about 200
  // bytes counted, rounded up.
  256;

/**
 * The longest seal signed or opened, from a principal's payload at every cap: base64url's 4
 * characters per 3 bytes, unpadded, then the prefix, the `.` before the signature and the signature
 * (64 bytes, 86 characters). Every list and string in a seal is capped, so a good seal never reaches
 * it, and a token is refused at creation (apps/gateway api/tokens.ts) for anything that would. Lists
 * always ride inline, never as a token id to look up (the review's decision), so the bound has to
 * cover them. Job, runner and service seals name a few short names and fall far below it.
 *
 * Cloudflare caps a request's headers at 128 KiB, and a seal rides in one: test/claims.test.ts holds
 * this under it. It bounds the Authorization header (getAuthClaims), not a seal in a JSON body,
 * whose route's own body cap bounds it.
 */
const MAX_SEAL_BYTES =
  SEAL_PREFIX.length +
  Math.ceil((MAX_SEAL_JSON * 4) / 3) +
  ".".length +
  Math.ceil((SIGNATURE_BYTES * 4) / 3);

// ---- The claims ----

/**
 * A fine-grained token's limits, as a principal's seal carries them: every narrowing its row holds
 * (apps/gateway accounts/account.ts TokenRow: permissions, repositories, refs, paths), each
 * required, so a forgotten one is a seal that doesn't open rather than a wider token. null is "no
 * narrowing", stated. apps/gateway/test/claims.test.ts checks at compile time that each narrowing
 * column of TokenRow has its field here.
 */
interface ClaimsToken {
  /** The token row's id. */
  readonly id: string;
  /** Permissions by GitHub name (TOKEN_SCOPES): `{contents: "write", issues: "read"}`. */
  readonly scopes: Readonly<Record<string, "read" | "write">>;
  /** Repository ids (at most MAX_TOKEN_REPOS), or every repository the principal reaches. */
  readonly repos: readonly number[] | "all";
  /** Ref patterns narrowing writes (at most MAX_TOKEN_REFS); null: every ref. */
  readonly refs: readonly string[] | null;
  /** Folders and files narrowing writes (at most MAX_TOKEN_PATHS); null: every path. */
  readonly paths: readonly string[] | null;
}

/** The kinds of principal with an account: a person, an agent, or a connector acting for its owner. */
type ClaimsPrincipalKind = "user" | "agent" | "connector";

/** A principal with an account. */
interface ClaimsPrincipal {
  readonly kind: ClaimsPrincipalKind;
  /** Authority goes by this id. */
  readonly id: number;
  /**
   * True at signing only: Repo policy is keyed by login until it moves to ids, so a Domain needs
   * it, and it holds for the seal's minute (a rename after that is a new seal).
   */
  readonly login: string;
  /** An agent's owner account id; null for a person. */
  readonly owner: number | null;
  /** An agent's chain of account ids, its creator first (at most MAX_CLAIMS_CHAIN). */
  readonly chain: readonly number[];
  /**
   * The token's limits; null for exactly the full credentials, a session or a full-access token
   * (TokenRow `full`, accounts/account.ts Verified `token: null`). A fine-grained token is never
   * null, however wide its limits.
   */
  readonly token: ClaimsToken | null;
  /**
   * Whether the principal is a site admin. The rule to judge every future claim by: a claim
   * carries only what its issuer is the authority for. Site admin lives on the principal's own
   * Account row, and auth signs the seal, so it is like identity; a role on a target belongs to the
   * target and never goes in a claim. True only for a user with a full credential (`token` null):
   * signing refuses it on an agent, a connector or a fine-grained token, and opening refuses a seal
   * that carries it so. Job, runner and service claims have no such field.
   */
  readonly siteAdmin: boolean;
  /** An agent's session (a session token, kind `a`), when it acts in one. */
  readonly session?: string;
}

/** A job's GITHUB_TOKEN once verified: its repository, run and capped permissions. repo's to state. */
interface ClaimsJob {
  readonly kind: "job";
  /** The repository's key, `r<id>`: its Repo object's name (apps/gateway env.ts repoDoName). */
  readonly r: string;
  /** owner/name, for messages only; authority goes by `r`. */
  readonly repo: string;
  readonly run: number;
  readonly job: number;
  readonly att: number;
  readonly perms: JobPerms;
}

/**
 * A registered runner (its raw `ghn_` token verified by auth). The rows decide and the claim only
 * narrows: take and finish check `runner` and `owner` against their own rows and refuse a queue not
 * in `queues`.
 */
interface ClaimsRunner {
  readonly kind: "runner";
  /** The registration id: its RunnerQueue's address (apps/gateway env.ts runnerQueueDoName). */
  readonly runner: string;
  /** The owning account's id. */
  readonly owner: number;
  /** The queues it may take from, from the registration row at verify (at most MAX_CLAIMS_QUEUES). */
  readonly queues: readonly string[];
}

/**
 * What a Worker says of itself when its code calls a Domain: why, and for whom. Who is the seal's
 * issuer, which only that Worker's key can sign; the purpose is its sender code's statement, which
 * the target's policy (requireService) names.
 */
interface ClaimsServiceDef {
  /** Why, as a stable name (`deliver`, `notify`): for the target's policy and its logs. */
  readonly purpose: string;
  /** The principal acted for, re-checked by the target; null when the call acts for no one. */
  readonly for: number | null;
}

/** A Worker calling a Domain: never a bare "service". */
interface ClaimsService extends ClaimsServiceDef {
  readonly kind: "service";
}

/** Who a seal names: identity and limits only. */
type Claims = ClaimsPrincipal | ClaimsJob | ClaimsRunner | ClaimsService;

/** Where a seal goes and which request signed it: what every signing takes beside the claims. */
interface ClaimsSealParams {
  /** The objects it is for, by their names (apps/gateway env.ts helpers); 1 to MAX_SEAL_AUD. */
  readonly aud: readonly string[];
  /** The signing request's (or alarm turn's) id, for logs. */
  readonly rid: string;
}

/** What service claims are signed from: what the calling Worker says of itself, and where it goes. */
interface ClaimsServiceMintParams extends ClaimsSealParams {
  readonly service: ClaimsServiceDef;
}

/** A seal's signed payload. */
interface ClaimsSealPayload {
  readonly v: typeof SEAL_VERSION;
  /** The Worker that signed it. */
  readonly iss: IssuerName;
  /** Which of the issuer's keys. */
  readonly kid: string;
  readonly sub: Claims;
  /** The objects it is for, by their names; 1 to MAX_SEAL_AUD. */
  readonly aud: readonly string[];
  /** Expiry, ms since the epoch: the signing isolate's clock plus the kind's lifetime. */
  readonly exp: number;
  /** The signing request's id, for logs. */
  readonly rid: string;
}

/** A seal opened: its claims, and the issuer that stated them, so an endpoint can check it. */
interface ClaimsOpened {
  readonly iss: IssuerName;
  readonly claims: Claims;
}

/**
 * A WebCrypto key as this runtime's crypto.subtle makes it. workerd and Node name the class alike,
 * but only the Workers types declare it as a global type, so it's named from the function that
 * makes it, and the library checks under either (test/tsconfig.json).
 */
type ClaimsKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;

/** Every issuer's public keys by kid: what a verifier needs, from CLAIMS_ISSUERS. */
type ClaimsIssuerKeys = ReadonlyMap<IssuerName, ReadonlyMap<string, ClaimsKey>>;

/** What opening a seal takes: the keys, the object it's presented at, and the time. */
interface ClaimsOpenParams {
  readonly keys: ClaimsIssuerKeys;
  /** The object's own name, from the helper that named it. */
  readonly self: string;
  /** ms since the epoch. */
  readonly now: number;
}

/** What getAuthClaims takes: as opening, with the clock read at the call when `now` is undefined. */
interface ClaimsAuthParams {
  readonly keys: ClaimsIssuerKeys;
  readonly self: string;
  readonly now?: number | undefined;
}

/** What an endpoint that takes service claims accepts: from which issuers, for which purpose. */
interface ClaimsServiceAccept {
  readonly iss: readonly IssuerName[];
  readonly purpose: string;
}

/** A seal's signing input, formatted: the encoded payload, and the bytes the signature covers. */
interface ClaimsSigningInput {
  /** `v2.<b64url(payload)>`. */
  readonly encoded: string;
  readonly bytes: Uint8Array;
}

// ---- Format ----

const encoder = new TextEncoder();
const decoder = new TextDecoder();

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

/** What a seal of `payload` signs: format only, no key. */
function sealSigningInput(payload: ClaimsSealPayload): ClaimsSigningInput {
  const encoded = SEAL_PREFIX + b64url(encoder.encode(canonicalJson(payload)));
  return { encoded, bytes: encoder.encode(encoded) };
}

/** The seal: the encoded payload and its signature. Format only. */
function formatSeal(encoded: string, signature: Uint8Array): string {
  return encoded + "." + b64url(signature);
}

/** The row of KIND_ISSUERS `claims` fall under. */
function kindRow(claims: Claims): ClaimsKindRow {
  switch (claims.kind) {
    case "user":
    case "agent":
    case "connector":
      return "principal";
    case "job":
    case "runner":
    case "service":
      return claims.kind;
  }
}

/** Whether `iss` may state `claims` (KIND_ISSUERS). */
function mayState(iss: IssuerName, claims: Claims): boolean {
  return KIND_ISSUERS[kindRow(claims)].includes(iss);
}

/** How long a seal of `claims` may live: a job's, its job; every other kind's, its request. */
function lifetimeOf(claims: Claims): number {
  return claims.kind === "job" ? MAX_JOB_CLAIMS_MS : CLAIMS_MS;
}

function isIssuerName(value: unknown): value is IssuerName {
  return ISSUER_NAMES.some((name) => name === value);
}

// ---- Opening ----

/** A refused seal: 401 with `type` saying why, so the caller's log does. */
function refused(type: string, message: string): HttpError {
  return new HttpError({ status: 401, type, message });
}

/** Whether `token` is a seal of any version rather than a raw token (SEAL_PREFIX). */
function isSeal(token: string): boolean {
  return ANY_SEAL_PREFIX.test(token);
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
function parseToken(value: unknown): ClaimsToken | undefined {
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
  kind: ClaimsPrincipalKind,
): ClaimsPrincipal | undefined {
  const token = value.token === null ? null : parseToken(value.token);
  if (
    !isId(value.id) ||
    !isName(value.login) ||
    !(value.owner === null || isId(value.owner)) ||
    !isIds(value.chain) ||
    value.chain.length > MAX_CLAIMS_CHAIN ||
    token === undefined ||
    typeof value.siteAdmin !== "boolean" ||
    // As signing refuses it: site admin on a user's full credential only.
    (value.siteAdmin && (kind !== "user" || token !== null)) ||
    !(value.session === undefined || isName(value.session))
  )
    return undefined;
  const principal: ClaimsPrincipal = {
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

function parseJob(value: Record<string, unknown>): ClaimsJob | undefined {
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

function parseRunner(value: Record<string, unknown>): ClaimsRunner | undefined {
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

function parseService(
  value: Record<string, unknown>,
): ClaimsService | undefined {
  if (!isName(value.purpose) || !(value.for === null || isId(value.for)))
    return undefined;
  return { kind: "service", purpose: value.purpose, for: value.for };
}

/** A signed payload's claims, if they have a kind's shape. */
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

/** A verified payload as a seal's, if it is one (its `v`, `iss` and `kid` already checked). */
function parsePayload(
  value: Record<string, unknown>,
  iss: IssuerName,
  kid: string,
): ClaimsSealPayload | undefined {
  if (
    typeof value.exp !== "number" ||
    !Number.isSafeInteger(value.exp) ||
    typeof value.rid !== "string" ||
    !isStrings(value.aud) ||
    value.aud.length === 0 ||
    value.aud.length > MAX_SEAL_AUD
  )
    return undefined;
  const sub = parseClaims(value.sub);
  if (sub === undefined) return undefined;
  return {
    v: SEAL_VERSION,
    iss,
    kid,
    sub,
    aud: value.aud,
    exp: value.exp,
    rid: value.rid,
  };
}

/**
 * `token` opened against `keys` at the object named `self` at `now`: its issuer and claims, or an
 * HttpError 401 thrown, its `type` saying why:
 * - `claims-version`: a seal of another version (its prefix, or its payload's `v`);
 * - `claims-invalid`: not a seal, malformed, a signature that doesn't verify, or an `exp` further
 *   ahead than its kind's lifetime (a clock badly off, or an exp no signer would set);
 * - `claims-issuer`: an issuer or key this Worker doesn't list, or a kind that issuer may not state
 *   (KIND_ISSUERS);
 * - `claims-expired`: past its `exp` and the skew;
 * - `claims-audience`: not addressed to `self`.
 * It assumes nothing of where the token came from: a header (getAuthClaims) or a JSON body (a pack
 * grant), whose route bounds its size. Pure: no calls and no state, so what interleaves at its
 * crypto await can't change its answer.
 */
async function openClaims(
  token: string,
  params: ClaimsOpenParams,
): Promise<ClaimsOpened> {
  if (!isSeal(token)) throw refused("claims-invalid", "The token isn't a seal");
  if (!token.startsWith(SEAL_PREFIX))
    throw refused(
      "claims-version",
      "The seal's version isn't " + String(SEAL_VERSION),
    );
  const parts = token.split(".");
  const encoded = parts[1] ?? "";
  const body = parts.length === 3 ? unb64url(encoded) : undefined;
  const signature = parts.length === 3 ? unb64url(parts[2] ?? "") : undefined;
  if (
    body === undefined ||
    signature === undefined ||
    signature.length !== SIGNATURE_BYTES
  )
    throw refused("claims-invalid", "The seal isn't one");
  // Read before the signature is checked, to pick the key: nothing in it is trusted until then.
  let payload: unknown;
  try {
    payload = JSON.parse(decoder.decode(body));
  } catch {
    throw refused("claims-invalid", "The seal's payload isn't JSON");
  }
  if (!isRecord(payload))
    throw refused("claims-invalid", "The seal's payload isn't one");
  if (payload.v !== SEAL_VERSION)
    throw refused(
      "claims-version",
      "The seal's version isn't " + String(SEAL_VERSION),
    );
  const { iss, kid } = payload;
  const key =
    isIssuerName(iss) && typeof kid === "string"
      ? params.keys.get(iss)?.get(kid)
      : undefined;
  if (!isIssuerName(iss) || typeof kid !== "string" || key === undefined)
    throw refused(
      "claims-issuer",
      "The seal's issuer or key isn't one this Worker lists",
    );
  if (
    !(await crypto.subtle.verify(
      "Ed25519",
      key,
      signature,
      encoder.encode(SEAL_PREFIX + encoded),
    ))
  )
    throw refused("claims-invalid", "The seal's signature doesn't verify");
  const opened = parsePayload(payload, iss, kid);
  if (opened === undefined)
    throw refused("claims-invalid", "The seal's payload isn't one");
  if (!mayState(iss, opened.sub))
    throw refused(
      "claims-issuer",
      iss + " may not state " + opened.sub.kind + " claims",
    );
  if (params.now > opened.exp + CLAIMS_SKEW_MS)
    throw refused("claims-expired", "The seal has expired");
  if (opened.exp - lifetimeOf(opened.sub) > params.now + CLAIMS_SKEW_MS)
    throw refused("claims-invalid", "The seal lives longer than its kind may");
  if (!opened.aud.includes(params.self))
    throw refused(
      "claims-audience",
      "The seal isn't addressed to " + params.self,
    );
  return { iss, claims: opened.sub };
}

/**
 * The claims of `request`, for the object named `params.self`. No Authorization: undefined, an
 * anonymous caller. A Bearer seal: its issuer and claims, or an HttpError 401 (openClaims; one over
 * MAX_SEAL_BYTES is `claims-invalid`, unopened). Anything else, a raw token or another scheme:
 * HttpError 401 `raw-token`, since only auth reads raw tokens, and a non-auth edge reading one as
 * anonymous would turn a forgotten seal into a public read.
 */
async function getAuthClaims(
  request: Request,
  params: ClaimsAuthParams,
): Promise<ClaimsOpened | undefined> {
  const header = request.headers.get("Authorization");
  if (header === null) return undefined;
  const token = /^Bearer (.+)$/i.exec(header)?.[1]?.trim() ?? "";
  if (!isSeal(token))
    throw refused(
      "raw-token",
      "This edge takes a seal, never a raw token (auth verifies those)",
    );
  if (token.length > MAX_SEAL_BYTES)
    throw refused("claims-invalid", "The seal is over its size");
  return await openClaims(token, {
    keys: params.keys,
    self: params.self,
    now: params.now ?? Date.now(),
  });
}

/**
 * `opened`'s service claims, if an issuer in `accept.iss` stated them for `accept.purpose`; else
 * HttpError 403 `service-refused`. The endpoint still checks `for` against its own policy.
 */
function requireService(
  opened: ClaimsOpened,
  accept: ClaimsServiceAccept,
): ClaimsService {
  const { claims } = opened;
  if (
    claims.kind !== "service" ||
    !accept.iss.includes(opened.iss) ||
    claims.purpose !== accept.purpose
  )
    throw new HttpError({
      status: 403,
      type: "service-refused",
      message:
        "This endpoint takes service claims for " +
        accept.purpose +
        " from " +
        accept.iss.join(", "),
    });
  return claims;
}

// ---- Keys ----

/** A configuration that can't be read: every call fails closed with a 500 that names it. */
function badConfig(message: string): HttpError {
  return new HttpError({ status: 500, type: "claims-config", message });
}

const imported = new Map<string, Promise<ClaimsIssuerKeys>>();

/** One issuer's public keys from its CLAIMS_ISSUERS entry: `[{kid, x}, …]`. */
async function importIssuer(
  iss: IssuerName,
  entry: unknown,
): Promise<ReadonlyMap<string, ClaimsKey>> {
  if (!Array.isArray(entry))
    throw badConfig("CLAIMS_ISSUERS." + iss + " isn't a list");
  const keys = new Map<string, ClaimsKey>();
  for (const item of entry) {
    if (
      !isRecord(item) ||
      typeof item.kid !== "string" ||
      !CLAIMS_KID.test(item.kid) ||
      !isName(item.x)
    )
      throw badConfig("CLAIMS_ISSUERS." + iss + " has a key without kid or x");
    if (keys.has(item.kid))
      throw badConfig(
        "CLAIMS_ISSUERS." + iss + " lists kid " + item.kid + " twice",
      );
    keys.set(
      item.kid,
      await crypto.subtle.importKey(
        "jwk",
        { kty: "OKP", crv: "Ed25519", x: item.x },
        { name: "Ed25519" },
        false,
        ["verify"],
      ),
    );
  }
  return keys;
}

/**
 * Every issuer's public keys from `json`, the CLAIMS_ISSUERS var: `{"<issuer>": [{kid, x}, …]}`.
 * An issuer not listed verifies nothing. Cached per json string, set before the first await so
 * concurrent first calls share one import; a failure (HttpError 500 `claims-config`) isn't kept.
 */
function importIssuerKeys(json: string): Promise<ClaimsIssuerKeys> {
  const cached = imported.get(json);
  if (cached !== undefined) return cached;
  const promise = (async () => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(json);
    } catch {
      throw badConfig("CLAIMS_ISSUERS isn't JSON");
    }
    if (!isRecord(parsed)) throw badConfig("CLAIMS_ISSUERS isn't an object");
    const keys = new Map<IssuerName, ReadonlyMap<string, ClaimsKey>>();
    for (const [iss, entry] of Object.entries(parsed)) {
      if (!isIssuerName(iss))
        throw badConfig("CLAIMS_ISSUERS names no issuer " + iss);
      keys.set(iss, await importIssuer(iss, entry));
    }
    return keys;
  })();
  imported.set(json, promise);
  void promise.catch(() => imported.delete(json));
  return promise;
}

export type {
  Claims,
  ClaimsToken as Token,
  ClaimsPrincipalKind as PrincipalKind,
  ClaimsPrincipal as Principal,
  ClaimsJob as Job,
  ClaimsRunner as Runner,
  ClaimsServiceDef as ServiceDef,
  ClaimsService as Service,
  ClaimsSealParams as SealParams,
  ClaimsServiceMintParams as ServiceMintParams,
  ClaimsSealPayload as SealPayload,
  ClaimsOpened as OpenedClaims,
  ClaimsIssuerKeys as IssuerKeys,
  ClaimsOpenParams as OpenParams,
  ClaimsAuthParams as AuthParams,
  ClaimsServiceAccept as ServiceAccept,
  ClaimsSigningInput as SigningInput,
  ClaimsKindRow as KindRow,
  ClaimsKey as Key,
  IssuerName,
  JobPerm,
  JobPerms,
};
export {
  CLAIMS_KID,
  CLAIMS_MS,
  CLAIMS_SKEW_MS,
  ISSUER_NAMES,
  JOB_PERMISSIONS,
  KIND_ISSUERS,
  MAX_CLAIMS_CHAIN,
  MAX_CLAIMS_KID,
  MAX_CLAIMS_NAME,
  MAX_CLAIMS_QUEUES,
  MAX_GRANT_PATHS,
  MAX_GRANT_REFS,
  MAX_GRANT_REPOS,
  MAX_JOB_CLAIMS_MS,
  MAX_LOGIN,
  MAX_NORMALIZED_PATTERN,
  MAX_PATH,
  MAX_PATTERN,
  MAX_SEAL_AUD,
  MAX_SEAL_AUD_NAME,
  MAX_SEAL_BYTES,
  MAX_TOKEN_PATH_BYTES,
  MAX_TOKEN_PATHS,
  MAX_TOKEN_REF_BYTES,
  MAX_TOKEN_REFS,
  MAX_TOKEN_REPOS,
  PATTERN_SHORT_PREFIX,
  SEAL_PREFIX,
  SEAL_VERSION,
  TOKEN_PERMISSIONS,
  TOKEN_SCOPES,
  capPerms,
  formatSeal,
  getAuthClaims,
  importIssuerKeys,
  isIssuerName,
  isSeal,
  lifetimeOf,
  mayState,
  openClaims,
  requireService,
  sealSigningInput,
};
