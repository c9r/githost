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
import { TOKEN_PERMISSIONS } from "./actions";
import type { JobPerms } from "./jobtoken";
import { MAX_GRANT_PATHS } from "./paths";

/** A seal's life: the request that minted it, and no longer. */
const CLAIMS_MS = 60_000;
/** Clock skew allowed between the isolate that minted a seal and the Domain that opens it. */
const CLAIMS_SKEW_MS = 5_000;
/**
 * The longest seal minted or opened: every list in it is bounded, so this is never reached by a
 * good one. The bound is a token at its caps: 64 paths of 400 characters, 20 ref patterns of 256
 * and 100 repository ids come to about 32 KiB of JSON, 43 KiB once base64url.
 */
const MAX_SEAL_BYTES = 64 * 1024;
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
const TOKEN_SCOPES: readonly string[] = TOKEN_PERMISSIONS;
/**
 * What starts every seal, and what no raw githost token can start with: tokens are `gh<k>_…`
 * (accounts/tokens.ts: ghp_, gho_, ghu_, ghr_, ghc_, gha_), a job's `ghs_…` (auth/jobtoken.ts), a
 * dispatch token's `ghr_…` (ci/dispatchtoken.ts) and a runner's `ghn_…` (runners/runner-api.ts),
 * all `gh`. So an edge tells a seal from a raw token by this prefix alone.
 */
const SEAL_PREFIX = "v1.";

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

/** What a Domain says of itself when it calls another: who, why, and for whom. */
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
  TOKEN_SCOPES,
  SEAL_PREFIX,
};
