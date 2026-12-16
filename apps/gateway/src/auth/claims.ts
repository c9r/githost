// The claims seal: how a Domain learns who is asking without a call (program
// projects/platform/notebooks/carrier.md, "Review of the claims credential" and "Revised after
// reading the skills"). The Account Domain verifies an outside caller's raw token once and mints a
// short-lived signed statement of who that is, the seal, for each Domain the request calls. The
// seal is the bearer token a DomainAccess carries (`formatAuthorization(token)`), and the Domain's
// endpoint handlers open it with getAuthClaims (auth/claims-auth.ts) into `claims`, then compute
// the caller's authority from their own state.
//
//   Authorization: Bearer v1.<b64url(canonical JSON Seal)>.<b64url(HMAC-SHA256(k, "v1." + b64url(Seal)))>
//
// Claims name identity and a token's limits, never a role on the target, visibility, plan or
// membership: those would go stale with no way to recall them. The rule to judge a new field by: a
// claim carries only what its minter is the authority for (ClaimsPrincipal.siteAdmin). Anonymous is `claims: undefined`;
// there is no anonymous kind and no system kind. A Domain's own alarm and actor receivers run ops
// with `{ context }` alone, authority having been checked when the message was enqueued.
//
// A seal is never stored: not in a queue message, alarm state, an outbox row or a log line. Queued
// work that acts for someone stores that principal's id as data; when its receiver calls another
// Domain, it carries service claims (auth/service-claims.ts) whose `for` names that id, and the
// target re-checks its own policy against it, so a principal revoked between enqueue and run loses
// the write.
//
// The modules: this one (types and limits, importable anywhere); claims-keys.ts (the key);
// claims-mint.ts (mintClaims: the Account Domain, runner verify and service-claims.ts only); service-claims.ts
// (mintServiceClaims: Domain sender code only); claims-auth.ts (getAuthClaims and the gateway's
// refuseOutsideSeal, importable anywhere). .oxlintrc.json and test/claims.test.ts hold the
// boundaries.
//
// Wire fields use null, not undefined, for "none" (`owner`, `token`, `for`): the seal is JSON, where
// an undefined member vanishes, and a fixed shape makes "this principal has no owner" a stated
// fact rather than a missing one.
import { MAX_GRANT_REFS, MAX_GRANT_REPOS } from "../accounts/grant";
import { MAX_LOGIN } from "../accounts/names";
import { MAX_NORMALIZED_PATTERN } from "../patterns";
import { TOKEN_PERMISSIONS } from "./actions";
import type { JobPerms } from "./jobtoken";
import { MAX_GRANT_PATHS, MAX_PATH } from "./paths";

/** A seal's life: the request that minted it, and no longer. */
const CLAIMS_MS = 60_000;
/** Clock skew allowed between the isolate that minted a seal and the Domain that opens it. */
const CLAIMS_SKEW_MS = 5_000;
/** The most links of an agent's chain a seal names (as access() takes it). */
const MAX_CLAIMS_CHAIN = 8;
/** The most queues a runner's seal names (its registration's, capped at verify). */
const MAX_CLAIMS_QUEUES = 16;
/** The most objects one seal is addressed to (a `repo:` search names up to 5). */
const MAX_SEAL_AUD = 5;
/**
 * A token's own caps, as its grant takes them (accounts/grant.ts, auth/paths.ts): the most
 * repositories, ref patterns and paths a seal's token names. Over one is refused, never cut: a cut
 * list would name a different token.
 */
const MAX_TOKEN_REPOS = MAX_GRANT_REPOS;
const MAX_TOKEN_REFS = MAX_GRANT_REFS;
const MAX_TOKEN_PATHS = MAX_GRANT_PATHS;
/** The permission names a token's scopes may hold (auth/actions.ts), so at most this many. */
const TOKEN_SCOPES: readonly string[] = [
  ...TOKEN_PERMISSIONS,
  "instance_export",
];
/**
 * What starts every seal, and what no raw githost token can start with: tokens are `gh<k>_…`
 * (accounts/tokens.ts: ghp_, gho_, ghu_, ghr_, ghc_, gha_), a job's `ghs_…` (auth/jobtoken.ts), a
 * dispatch token's `ghr_…` (ci/dispatchtoken.ts) and a runner's `ghn_…` (runners/runner-api.ts),
 * all `gh`. So an edge tells a seal from a raw token by this prefix alone.
 */
const SEAL_PREFIX = "v1.";
/**
 * A token's ref pattern, normalized (patterns.ts), and a token's path entry (auth/paths.ts), at
 * most, in UTF-8 bytes (util/utf8.ts utf8Length): creation, mint and this bound count the same way.
 */
const MAX_TOKEN_REF_BYTES = MAX_NORMALIZED_PATTERN;
const MAX_TOKEN_PATH_BYTES = MAX_PATH;
/** A seal's free-form names (a token's id, an agent's session, the minting request's rid), at most. */
const MAX_CLAIMS_NAME = 128;

/**
 * JSON bytes per UTF-16 unit of a name (login, token id, session, rid, object name), at most: a BMP
 * character is 3 bytes of UTF-8 (a pair is 4 for 2 units), `"` and `\` are 2. JSON's 6-byte
 * `\uXXXX` escapes go only to control characters and half surrogate pairs, which mint refuses
 * (claims-mint.ts).
 */
const JSON_UNIT = 3;
/**
 * JSON bytes per UTF-8 byte of a token's ref or path, at most: a multi-byte character's bytes are
 * as many bytes of JSON, and `"` (which refs and paths may hold) and `\` are written with a
 * backslash, 2 for 1. JSON's 6-byte `\uXXXX` escapes go only to control characters and half
 * surrogate pairs, which creation (api/tokens.ts, auth/paths.ts) and mint (claims-mint.ts) refuse.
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
  // login: the longest of any kind. Its pattern makes it ASCII, but mint checks only its length.
  jsonStrings(1, MAX_LOGIN) +
  // token.id, session and rid.
  jsonStrings(3, MAX_CLAIMS_NAME) +
  // aud: every object name at its longest (env.ts OBJECT_NAME: 16 characters).
  jsonStrings(MAX_SEAL_AUD, 16) +
  // id, owner and exp.
  3 * JSON_ID +
  // Every key, brace, bracket and colon, `v`, the kind's name and siteAdmin's `false`: about 190
  // bytes counted, rounded up.
  256;

/**
 * The longest seal minted or opened, from a principal's payload at every cap: base64url's 4
 * characters per 3 bytes, unpadded, then the prefix, the `.` before the MAC and the MAC (32 bytes, 43
 * characters). Every list and string in a seal is capped, so a good seal never reaches it, and a
 * token is refused at creation (api/tokens.ts) for anything that would. Lists always ride inline,
 * never as a token id to look up (the review's decision), so the bound has to cover them. Job,
 * runner and service seals name a few short names and fall far below it.
 *
 * Cloudflare caps a request's headers at 128 KiB, and a seal rides in one: test/claims.test.ts
 * holds this under it.
 */
const MAX_SEAL_BYTES =
  SEAL_PREFIX.length +
  Math.ceil((MAX_SEAL_JSON * 4) / 3) +
  ".".length +
  Math.ceil((32 * 4) / 3);

/**
 * A fine-grained token's limits, as a principal's seal carries them: every narrowing its row holds
 * (accounts/account.ts TokenRow: permissions, repositories, refs, paths), each required, so a
 * forgotten one is a seal that doesn't open rather than a wider token. null is "no narrowing",
 * stated. test/claims.test.ts checks at compile time that each narrowing column of TokenRow has
 * its field here.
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
  /** Folders and files narrowing writes (auth/paths.ts; at most MAX_TOKEN_PATHS); null: every path. */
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
   * True at mint time only: Repo policy is keyed by login until it moves to ids, so a Domain needs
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
   * carries only what its minter is the authority for. Site admin lives on the principal's own
   * Account row, and Account mints the seal, so it is like identity; a role on a target belongs to
   * the target and never goes in a claim. True only for a user with a full credential (`token`
   * null): mintClaims refuses it on an agent, a connector or a fine-grained token, and opening
   * refuses a seal that carries it so. Job, runner and service claims have no such field.
   */
  readonly siteAdmin: boolean;
  /** An agent's session (a session token, kind `a`), when it acts in one. */
  readonly session?: string;
}

/** A job's GITHUB_TOKEN (auth/jobtoken.ts JobClaims) once verified: its repository, run and capped permissions. */
interface ClaimsJob {
  readonly kind: "job";
  /** The repository's key, `r<id>`: its Repo object's name (env.ts repoDoName). */
  readonly r: string;
  /** owner/name, for messages only; authority goes by `r`. */
  readonly repo: string;
  readonly run: number;
  readonly job: number;
  readonly att: number;
  readonly perms: JobPerms;
}

/**
 * A registered runner (its raw `ghn_` token verified by Account's POST /runner/verify). The rows
 * decide and the claim only narrows: take and finish check `runner` and `owner` against their own
 * rows and refuse a queue not in `queues`.
 */
interface ClaimsRunner {
  readonly kind: "runner";
  /** The registration id: its RunnerQueue's address (env.ts runnerQueueDoName). */
  readonly runner: string;
  /** The owning account's id. */
  readonly owner: number;
  /** The queues it may take from, from the registration row at verify (at most MAX_CLAIMS_QUEUES). */
  readonly queues: readonly string[];
}

/**
 * What a Domain says of itself when it calls another: who, why, and for whom. `from` and `purpose`
 * are our own sender code's statement, not proof of which Domain called: any code holding the key
 * could write them. The boundary is that no outside-facing route can mint them (service-claims.ts
 * imports, held by test/claims.test.ts), so a receiver's purpose policy (Tenant's construct and
 * delete) trusts our sender code, not the network.
 */
interface ClaimsServiceDef {
  /** The calling Domain's object name (env.ts helpers). */
  readonly from: string;
  /** Why, as a stable name (`deliver`, `notify`): for the target's policy and its logs. */
  readonly purpose: string;
  /** The principal acted for, re-checked by the target; null when the call acts for no one. */
  readonly for: number | null;
}

/** One Domain calling another (auth/service-claims.ts): never a bare "service". */
interface ClaimsService extends ClaimsServiceDef {
  readonly kind: "service";
}

/** Who a seal names: identity and limits only. */
type Claims = ClaimsPrincipal | ClaimsJob | ClaimsRunner | ClaimsService;

/** Where a seal goes and which request minted it: what every mint takes beside the claims. */
interface ClaimsSealParams {
  /** The objects it is for, by their names (env.ts helpers); 1 to MAX_SEAL_AUD. */
  readonly aud: readonly string[];
  /** The minting request's (or alarm turn's) id, for logs. */
  readonly rid: string;
}

/** What mintClaims takes: the claims the seal names (`sub`), and where it goes. */
interface ClaimsMintParams extends ClaimsSealParams {
  readonly sub: Claims;
}

/** What mintServiceClaims takes: what the calling Domain says of itself, and where it goes. */
interface ClaimsServiceMintParams extends ClaimsSealParams {
  readonly service: ClaimsServiceDef;
}

/** A seal's signed payload. */
interface ClaimsSeal {
  readonly v: 1;
  readonly claims: Claims;
  /** The objects it is for, by their names (env.ts helpers); 1 to MAX_SEAL_AUD. */
  readonly aud: readonly string[];
  /** Expiry, ms since the epoch: the minting isolate's clock + CLAIMS_MS. */
  readonly exp: number;
  /** The minting request's id, for logs. */
  readonly rid: string;
}

/** What the key reads of the environment. Env has it. */
interface ClaimsSecretEnv {
  readonly INTERNAL_SECRET?: string | undefined;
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
  ClaimsSeal as Seal,
  ClaimsSealParams as SealParams,
  ClaimsMintParams as MintParams,
  ClaimsServiceMintParams as ServiceMintParams,
  ClaimsSecretEnv as SecretEnv,
};
export {
  CLAIMS_MS,
  CLAIMS_SKEW_MS,
  MAX_SEAL_BYTES,
  MAX_CLAIMS_CHAIN,
  MAX_CLAIMS_QUEUES,
  MAX_SEAL_AUD,
  MAX_TOKEN_REPOS,
  MAX_TOKEN_REFS,
  MAX_TOKEN_PATHS,
  MAX_TOKEN_REF_BYTES,
  MAX_TOKEN_PATH_BYTES,
  MAX_CLAIMS_NAME,
  TOKEN_SCOPES,
  SEAL_PREFIX,
};
