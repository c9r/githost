// The claims credential: how a callee learns who is asking without a call (program
// projects/platform/notebooks/system-design.md, "Claims on a call", which wins; design/lib.md;
// design/secrets.md for the keys). One header carries everything a callee checks:
//
//   Authorization: Bearer v2.<b64url(JSON payload)>.<b64url(Ed25519 signature over "v2." + b64url(payload))>
//   payload = { v: 2, iss, kid, sub, aud, exp, rid }
//
// Two kinds of key sign. auth's principal ring (PRINCIPAL_KEYS) signs the principal seal, auth's
// statement of who a credential is, and a runner's. Each Worker's own service ring (SERVICE_KEYS)
// signs its service claims, and repo's also signs job claims and pack grants. A verifier holds
// public keys only: PRINCIPAL_PUBLIC_KEYS and SERVICE_PUBLIC_KEYS. Which kind comes from which ring
// and which issuers is one table here (KIND_KEYS), read on every open and every signing, so a seal
// can't pass for a service claim nor a service claim for a seal: they're under different keys.
//
// A service claim nests the principal: its `on` is the principal seal, a runner's, or a CI job's
// claims, verbatim, and the verifier opens both, so a seal lifted from one call can't be replayed by
// another Worker or for another purpose. Or it says `anonymous` (a signed-out caller), or `for` a
// principal's id (background work, whose authority the callee checks now). A job rides in `on`
// because a front opens a runner's GITHUB_TOKEN itself (repo mints it addressed to git, api and
// repo) and passes it on without a call to auth; the kind table holds it to repo's ring and 24 h.
//
// `aud` names Workers by role, never objects (system-design.md): a front can't know an object's id
// before it resolves a name, and authority comes from the callee's own rows anyway.
//
// A seal says who, never what they may do. Authority (site admin, membership, roles, grants,
// visibility) is read from the callee's rows on every call, so a principal claim has a fixed key set
// and the parser refuses any other key: no authority can ride in one.
//
// This module verifies and formats; it holds no key and signs nothing. Signing is claims-sign.ts, a
// subpath of its own so each Worker's lint can confine who imports it to its sender modules.
//
// One exception, and it's a version, not authority: an agent's seal carries `grantVersion`, the
// version of the grant its owner set on it. The grant itself lives in the agent's home Tenant
// (system-design.md); a Domain acting for an agent compares the two (checkGrantVersion) and refuses
// a seal older than the Tenant's, so narrowing, revoking or stopping an agent takes effect on the
// next request instead of within the seal's 60 s.
//
// Changing the seal. Workers change over one at a time in a deploy, and a key rotation reaches them
// one at a time too, so for a few minutes old and new answer side by side. The parser stays strict
// (any key it doesn't know refuses the seal: nothing that narrows what a seal allows is ever
// ignored), so a change goes out readers first: a release that adds a field or a version opens both
// the old shape and the new and still makes the old; the next release makes the new. A key goes the
// same way: published to every verifier, then signed with, then dropped (design/secrets.md). And a
// seal a Worker can't open for want of what the next release brings (another version, a key it
// doesn't list yet, a key its parser doesn't know under a signature that verifies) is 503 with
// Retry-After (`changeover`), never 401 nor 500, so the caller tries again once the deploy is over;
// unless the seal is already past its expiry, which is 401 claims-expired, so its holder renews it.
// The fixtures (test/fixtures/claims) hold every seal a released Worker made: none is ever
// remade, so a reader that can't open one fails the test before it ships.
//
// Wire fields use null for "none" (`owner`, `token`, `session`, `grantVersion`, `for`, `write`): the payload is
// JSON, where an undefined member vanishes, and a fixed shape makes "none" a stated fact.
import { b64url, unb64url, utf8Length } from "./bytes.ts";
import { HttpError } from "./http-error.ts";

// ---- What a token may name: the caps, kept here so signing and the bound share them ----

/** The longest login of any kind: an owned agent's, an acceptance-length owner, `/`, a name. */
const MAX_LOGIN = 100 + 1 + 39;
/** At most this many repositories in a grant (a token's limit). */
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
/** What a pattern's normalization may put in front of it. */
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
  "variables",
  "repository_hooks",
  "administration",
  "metadata",
  // An organization's Projects (GitHub's organization_projects): read reads them as a member does,
  // write also makes them. Org-wide, so a grant's repositories don't narrow it.
  "organization_projects",
  // Write only: changing workflows and hooks, which run with the repository's secrets (repo's
  // path-gate.ts WORKFLOW_PATHS). Contents: write alone doesn't, as on GitHub.
  "workflows",
  // GitHub's deployments and their statuses (repo's deployments aspect).
  "deployments",
] as const;
/**
 * What an agent's grant may name: a token's permissions, and `agents: "write"`, to make agents and
 * start them. A person's token says the same with the organization it's for (`agentsOrg`).
 */
const GRANT_PERMISSIONS = [...TOKEN_PERMISSIONS, "agents"] as const;
/** What a job token may carry: write at most; never secrets, variables, repository_hooks, administration. */
const JOB_PERMISSIONS = [
  "contents",
  "issues",
  "pull_requests",
  "checks",
  "actions",
  "metadata",
  "deployments",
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

// ---- Workers, rings, kinds and lifetimes ----

/**
 * The Workers that hold a key, by role (system-design.md; the router and hooks hold none). An issuer
 * is a Worker, and so is an audience: `aud` names the Workers a claim may be presented at, and
 * `self` is the callee's own role.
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

/** The two kinds of ring: auth's principal ring, and each Worker's own service ring. */
type ClaimsRing = "principal" | "service";

/** Claims kinds by who may state them: the three principal kinds are one row. */
type ClaimsKindRow =
  | "principal"
  | "runner"
  | "job"
  | "report"
  | "packs"
  | "service";

/** What may sign a kind of claims: which ring, held by which issuers. */
interface ClaimsKindKeys {
  readonly ring: ClaimsRing;
  readonly iss: readonly IssuerName[];
  /** How long it may live, ms. */
  readonly lifetime: number;
}

/** A seal's life: the request that signed it, and no longer. Principal, runner and service claims. */
const CLAIMS_MS = 60_000;
/**
 * A job's claims live for the job, not a request: at most as long as job tokens live today (the
 * gateway's MAX_JOB_TOKEN_MS, which every job's GITHUB_TOKEN is minted for, whatever its timeout).
 * plat-d1 sets the job's own timeout with the move of job tokens to repo's key.
 */
const MAX_JOB_CLAIMS_MS = 24 * 3600_000;
/**
 * A pack grant lives for a Container job at most (repo-packs.md); the engine itself refuses a
 * non-job purpose expiring more than 10 minutes out.
 */
const MAX_PACKS_CLAIMS_MS = 6 * 3600_000;
/** Clock skew allowed between the isolate that signed a seal and the callee that opens it. */
const CLAIMS_SKEW_MS = 5_000;

/**
 * Which ring and issuers may state which claims (system-design.md, "Who may issue which kind"): a
 * principal or a runner only auth's principal ring; a job or a pack grant only repo's service ring;
 * a job's report only the engine's service ring; a service claim any Worker's own service ring. The one table: opening and signing both read it.
 * (The engine's pack-job report goes unsigned by queue, so it has no kind here: repo-packs.md.)
 */
const KIND_KEYS: Readonly<Record<ClaimsKindRow, ClaimsKindKeys>> = {
  principal: { ring: "principal", iss: ["auth"], lifetime: CLAIMS_MS },
  runner: { ring: "principal", iss: ["auth"], lifetime: CLAIMS_MS },
  job: { ring: "service", iss: ["repo"], lifetime: MAX_JOB_CLAIMS_MS },
  report: { ring: "service", iss: ["engine"], lifetime: MAX_JOB_CLAIMS_MS },
  packs: { ring: "service", iss: ["repo"], lifetime: MAX_PACKS_CLAIMS_MS },
  service: { ring: "service", iss: ISSUER_NAMES, lifetime: CLAIMS_MS },
};

/** The one audience a pack grant may have: the engine, whose Domain and egress check it. */
const PACKS_AUD: readonly IssuerName[] = ["engine"];

/** The most links of an agent's chain a seal names. */
const MAX_CLAIMS_CHAIN = 8;
/** The most queues a runner's seal names (its registration's, capped at verify). */
const MAX_CLAIMS_QUEUES = 16;
/** The most Workers one claim is addressed to: each role once. */
const MAX_SEAL_AUD = ISSUER_NAMES.length;
/**
 * A token's own caps, as its grant takes them: the most repositories, ref patterns and paths a
 * seal's token names. Over one is refused, never cut: a cut list would name a different token.
 */
const MAX_TOKEN_REPOS = MAX_GRANT_REPOS;
const MAX_TOKEN_REFS = MAX_GRANT_REFS;
const MAX_TOKEN_PATHS = MAX_GRANT_PATHS;
/**
 * What a token may carry beyond any repository's permissions. `instance_export: read` reads the
 * instance's whole export, for a backup job (program#375): only a site administrator's own token,
 * made signed in, with an end, no repositories and no other permission (auth's createToken), and
 * taken only by api's exportReader, which asks auth again whether its person is an administrator.
 * Never in GRANT_PERMISSIONS: no agent carries one.
 */
const INSTANCE_PERMISSIONS = ["instance_export"] as const;
/** The permission names a token's scopes may hold, so at most this many. */
const TOKEN_SCOPES: readonly string[] = [
  ...TOKEN_PERMISSIONS,
  ...INSTANCE_PERMISSIONS,
];
/**
 * A token's ref pattern, normalized, and a token's path entry, at most, in UTF-8 bytes
 * (bytes.ts utf8Length): creation, signing and this bound count the same way.
 */
const MAX_TOKEN_REF_BYTES = MAX_NORMALIZED_PATTERN;
const MAX_TOKEN_PATH_BYTES = MAX_PATH;
/** A seal's free-form names (a token's id, an agent's session, the signing request's rid), at most. */
const MAX_CLAIMS_NAME = 128;
/** A personal token's name, at most, in characters: within MAX_CLAIMS_NAME, since its seal carries it as `via`. */
const MAX_TOKEN_NAME = 100;
/**
 * A pack grant's storage key and write prefix, at most, in UTF-8 bytes: R2's own cap on a key. A
 * grant rides in a JSON body, never a header, so MAX_SEAL_BYTES doesn't count it.
 */
const MAX_PACKS_KEY_BYTES = 1024;
/** A key's id within its ring, at most, in characters of CLAIMS_KID. */
const MAX_CLAIMS_KID = 64;
/**
 * What a kid may be: config names it (secrets.md starts every ring at `k1`), and ASCII without JSON
 * escapes keeps its share of MAX_SEAL_BYTES a byte a character. Every import refuses another.
 */
const CLAIMS_KID = /^[A-Za-z0-9._-]{1,64}$/;
/**
 * What a service claim's purpose may be: a stable name (`deliver`, `inbox/wake`), ASCII without
 * escapes so the bound counts it a byte a character.
 */
const CLAIMS_PURPOSE = /^[a-z][a-z0-9/._-]{0,63}$/;
/** A purpose's length, at most. */
const MAX_CLAIMS_PURPOSE = 64;
/** A pack grant's digest: b64url of a SHA-256, 32 bytes, unpadded. */
const PACKS_DIGEST = /^[A-Za-z0-9_-]{43}$/;
/** The purposes a pack grant may have (repo-packs.md). */
/**
 * What a pack grant is for. `follow`: one clone's follow of its flight (program cover-flight.md, "A
 * follow past ten minutes"), accepted only by the engine's /flight/follow, for the follow's whole
 * life (FOLLOW_CAP_MS) where a call's other grants last 10 minutes.
 */
const PACKS_PURPOSES = [
  "fetch",
  "push",
  "code",
  "job",
  "log",
  "follow",
] as const;
type PacksPurpose = (typeof PACKS_PURPOSES)[number];
/** The longest issuer name, which is also the longest audience name. */
const MAX_ISSUER_NAME = Math.max(...ISSUER_NAMES.map((name) => name.length));

/** The wire version this code signs and opens. Another is refused (claims-version), never guessed. */
const SEAL_VERSION = 2;
/**
 * What starts every seal of this version. Every seal starts `v<digits>.`, and no raw githost token
 * can: tokens are `gh<k>_…` (ghp_, gho_, ghu_, ghr_, ghc_, gha_, a job's ghs_, a runner's ghn_), all
 * `gh`. So an edge tells a seal from a raw token by its first bytes.
 */
const SEAL_PREFIX = "v2.";
/** Any version's prefix: what makes a token a seal at all. */
const ANY_SEAL_PREFIX = /^v[0-9]+\./;
/** An Ed25519 signature's bytes. */
const SIGNATURE_BYTES = 64;

/**
 * JSON bytes per UTF-16 unit of a name (login, token id, session, rid), at most: a BMP character is
 * 3 bytes of UTF-8 (a pair is 4 for 2 units), `"` and `\` are 2. JSON's 6-byte `\uXXXX` escapes go
 * only to control characters and half surrogate pairs, which signing refuses (claims-sign.ts).
 */
const JSON_UNIT = 3;
/**
 * JSON bytes per UTF-8 byte of a token's ref or path, at most: a multi-byte character's bytes are
 * as many bytes of JSON, and `"` and `\` are written with a backslash, 2 for 1.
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
/** JSON bytes of `count` ASCII strings without escapes of `chars` characters each. */
const jsonAscii = (count: number, chars: number): number =>
  count * (chars + JSON_ITEM);
/** A seal of a payload of `json` bytes: base64url's 4 characters per 3 bytes, unpadded, the prefix, `.` and the signature. */
const sealBytesOf = (json: number): number =>
  SEAL_PREFIX.length +
  Math.ceil((json * 4) / 3) +
  ".".length +
  Math.ceil((SIGNATURE_BYTES * 4) / 3);

/** What every payload has beside its sub: iss, kid, aud at every role, exp and rid. */
const PAYLOAD_JSON =
  jsonAscii(1, MAX_ISSUER_NAME) +
  jsonAscii(1, MAX_CLAIMS_KID) +
  jsonAscii(MAX_SEAL_AUD, MAX_ISSUER_NAME) +
  JSON_ID +
  jsonStrings(1, MAX_CLAIMS_NAME) +
  // Its keys, braces, brackets and colons, and `v`.
  64;

/** The longest principal seal's JSON payload: a principal with a token at every cap. */
const MAX_PRINCIPAL_JSON =
  PAYLOAD_JSON +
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
  // login: the longest of any kind.
  jsonStrings(1, MAX_LOGIN) +
  // token.id, credential (a token's id or an app's name), the token's via and session.
  jsonStrings(4, MAX_CLAIMS_NAME) +
  '"via":'.length +
  // the token's viaApp, with its via.
  '"viaApp":,'.length +
  JSON_ID +
  // id, owner, token.expiresAt, token.agentsOrg and credential.expiresAt.
  5 * JSON_ID +
  // grantVersion: an agent's, at its longest (a person's or connector's null is shorter).
  '"grantVersion":'.length +
  JSON_ID +
  // stopped: when and by whom, at its longest.
  '"stopped":{"at":,"by":},'.length +
  JSON_ID +
  jsonStrings(1, MAX_LOGIN) +
  // Every key, brace, bracket and colon of sub and token, and the kind's name: about 220 bytes.
  256;

/**
 * The longest principal seal signed or opened: a principal at every cap. Every list and string in a
 * seal is capped, so a good seal never reaches it. Lists always ride inline, never as a token id to
 * look up, so the bound has to cover them. Runner seals name a few short names and fall far below it,
 * and so do job claims (four ids and at most six permissions); signing holds both to it, so it bounds
 * whatever rides in a service claim's `on`.
 */
const MAX_PRINCIPAL_SEAL_BYTES = sealBytesOf(MAX_PRINCIPAL_JSON);

/**
 * The longest service claim's JSON payload: one `on` the longest principal seal (base64url and
 * dots, so no escapes), with its purpose. One on a job's claims, or an anonymous or `for` service
 * claim, is far smaller.
 */
const MAX_SERVICE_JSON =
  PAYLOAD_JSON +
  jsonAscii(1, MAX_PRINCIPAL_SEAL_BYTES) +
  jsonAscii(1, MAX_CLAIMS_PURPOSE) +
  // Its keys, braces and colons, and the kind's name.
  64;

/**
 * The longest claims an Authorization header carries: a service claim on the longest principal seal.
 * Cloudflare caps a request's headers at 128 KiB: test/claims.test.ts holds this under it, with room
 * for the request's other headers. It bounds the header (getAuthClaims), not a pack grant in a JSON
 * body, whose route's own body cap bounds it.
 */
const MAX_SEAL_BYTES = sealBytesOf(MAX_SERVICE_JSON);

// ---- The claims ----

/**
 * A fine-grained token's limits, as a principal's seal carries them: every narrowing its row holds
 * (permissions, repositories, refs, paths), each required, so a forgotten one is a seal that doesn't
 * open rather than a wider token. null is "no narrowing", stated.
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
  /**
   * When the token ends, ms since the epoch; null: never. Verify has refused an ended one already.
   * The end is the token's, never an agent's that it makes or manages (lib's grant.ts excessOfToken).
   */
  readonly expiresAt: number | null;
  /**
   * The one organization whose agents the token manages (its `agents: write`); null: none. Only a
   * person's token has it, and each route that takes it checks the person owns the organization.
   */
  readonly agentsOrg: number | null;
}

/**
 * The program a person's act was made through (githost#112): the name of the personal token they
 * gave it, when that token's acts are shown as a program's. Undefined for a person's own act (signed
 * in, their own Claude login through a connector, gh's device flow) and for any agent's, which is
 * its own account already.
 */
function viaOf(
  principal: Pick<ClaimsPrincipal, "kind" | "credential">,
): string | undefined {
  return principal.kind === "user" && principal.credential.kind === "token"
    ? principal.credential.via
    : undefined;
}

/**
 * The app id GitHub's `performed_via_github_app` gives the program viaOf names (githost#112): the
 * token's own, random (newTokenAppId), so it's the same wherever that token's acts are shown and
 * derives from nothing anyone else is shown. A slug carrying it is what finds the token's name and
 * person (GET /apps/{slug}); nothing grants or decides anything by it. Undefined where viaOf is.
 */
function viaAppOf(
  principal: Pick<ClaimsPrincipal, "kind" | "credential">,
): number | undefined {
  return viaOf(principal) === undefined || principal.credential.kind !== "token"
    ? undefined
    : principal.credential.viaApp;
}

/** A new personal token's app id (viaAppOf): a random positive safe integer, 53 bits. */
function newTokenAppId(): number {
  const [high = 0, low = 0] = crypto.getRandomValues(new Uint32Array(2));
  const n = (high & 0x1fffff) * 4294967296 + low;
  return n === 0 ? 1 : n;
}

/**
 * What a fine-grained token may do, as GitHub names it: each permission it holds, in
 * TOKEN_PERMISSIONS' order; metadata read always, since any token sees a repository it reaches;
 * agents write for one that manages an organization's agents; and each instance permission it
 * holds (INSTANCE_PERMISSIONS). What a holder is told (api's
 * X-Githost-Token-Permissions, mcp's whoami).
 */
function permissionsOfToken(
  token: ClaimsToken,
): readonly (readonly [string, "read" | "write"])[] {
  const out: (readonly [string, "read" | "write"])[] = [];
  for (const name of TOKEN_PERMISSIONS) {
    const level = token.scopes[name];
    if (level !== undefined) out.push([name, level]);
    else if (name === "metadata") out.push([name, "read"]);
  }
  if (token.agentsOrg !== null) out.push(["agents", "write"]);
  for (const name of INSTANCE_PERMISSIONS) {
    const level = token.scopes[name];
    if (level !== undefined) out.push([name, level]);
  }
  return out;
}

/** The kinds of principal with an account: a person, an agent, or a connector acting for its owner. */
type ClaimsPrincipalKind = "user" | "agent" | "connector";

/** The credential a principal's seal was signed for. */
type ClaimsCredential =
  /** A web session the person signed in to. */
  | { readonly kind: "signed-in" }
  /**
   * A personal token by its id, or a web session that token opened, which ends with it. `expiresAt`:
   * when the token ends, ms since the epoch, null never. A token it gives ends no later (auth).
   */
  | {
      readonly kind: "token";
      readonly id: string;
      readonly expiresAt: number | null;
      /**
       * True when its own person made it in a session they signed in to (auth's madeBy and madeWith): a
       * credential a person chose to make, which an agent can't. Absent otherwise. Repo's keys take it.
       */
      readonly madeSignedIn?: true;
      /**
       * True when what was presented is a web session the token opened, not the token itself. Such a
       * session can't open another (auth's person sign-in link). Absent for the token.
       */
      readonly opened?: true;
      /**
       * The token's name, for a token whose acts are shown as a program's: "mona via agent-programs"
       * (githost#112). Absent for one that's its person's own hands (gh's device flow), and for one
       * whose row is gone. Only a person's is shown (viaOf).
       */
      readonly via?: string;
      /**
       * Its program's app id, with `via` (viaAppOf): random, kept on the token's row, so it derives
       * from nothing anyone else is shown. Absent where `via` is.
       */
      readonly viaApp?: number;
    }
  /** An agent's session token, its runner's (`session` names the session). */
  | { readonly kind: "session" }
  /**
   * An agent's session in its container's browser (`ghw_`, a cookie that session's token got for
   * githost's pages alone): the session token's identity and authority, and its limits (`session`
   * names the session), for pages only. Never git's, the API's or MCP's.
   */
  | { readonly kind: "browser" }
  /** A connected app's access token. */
  | { readonly kind: "connector"; readonly app: string }
  /**
   * A site administrator's restore of the instance from a backup (`restore` names it: the engine's
   * RestoreDomain's id for the run), which api asks auth for on each of the restore Container's calls
   * (apps/api/src/admin/instance-restore.ts). It never leaves api's call, and nothing but the restore's
   * own requests (RESTORE_CALLS) is served on it.
   */
  | { readonly kind: "instance-restore"; readonly restore: string };

/**
 * A principal with an account: who, and the credential's own ceiling, never what they may do. No
 * authority field (site admin, a role, membership, a grant): the callee reads those from its rows
 * on every call, and the parser refuses a principal with any key not listed here.
 */
interface ClaimsPrincipal {
  readonly kind: ClaimsPrincipalKind;
  /** Authority goes by this id. */
  readonly id: number;
  /**
   * True at signing only: some policy is keyed by login until it moves to ids, and it holds for the
   * seal's minute (a rename after that is a new seal).
   */
  readonly login: string;
  /** An agent's owner account id; null for a person or a connector. The parser refuses any other combination. */
  readonly owner: number | null;
  /** An agent's chain of account ids, its creator first (at most MAX_CLAIMS_CHAIN). */
  readonly chain: readonly number[];
  /**
   * The token's limits; null for exactly the full credentials, a session or a full-access token. A
   * fine-grained token is never null, however wide its limits.
   */
  readonly token: ClaimsToken | null;
  /**
   * What the principal presented, so what a token made can be found after it's revoked, and an act
   * that takes a person signed in can tell. It narrows nothing (`token` does).
   */
  readonly credential: ClaimsCredential;
  /** An agent's session (a session token, kind `a`) when it acts in one; else null. */
  readonly session: string | null;
  /**
   * An agent's grant version as auth read it at signing (0 or more), whether or not the agent has a
   * grant: auth bumps it when the grant narrows, the agent's token is revoked or the agent is
   * stopped. Null for a person or a connector, which have no grant. The parser refuses any other
   * combination, so a seal never leaves the check out by omission.
   */
  readonly grantVersion: number | null;
  /**
   * Set while an agent is stopped, whichever of its tokens was presented: it may read, and save
   * its work, and nothing else (getAuthClaims, repo's can()). Absent: not stopped. auth alone says
   * it, in the one function that signs a principal.
   */
  readonly stopped?: ClaimsStopped;
}

/** An agent's stop: when, ms since the epoch, and the login of who stopped it. */
interface ClaimsStopped {
  readonly at: number;
  readonly by: string;
}

/** A CI job's GITHUB_TOKEN: its repository, run and capped permissions. repo's to state. */
interface ClaimsJob {
  readonly kind: "job";
  /** The repository's id. */
  readonly repoId: number;
  readonly run: number;
  readonly job: number;
  readonly attempt: number;
  readonly perms: JobPerms;
}

/**
 * A CI job's own calls home: its reports, log, artifacts and caches, and nothing else. The engine's
 * to state, for the Container it started for that job, as each call leaves it (a job never holds
 * one there); a native runner's is made once, with the job. It isn't what the job may do with the
 * repository, which is the job's own claims (ClaimsJob): only the routes under the job's own path
 * take this, and they check the job is still going.
 */
interface ClaimsReport {
  readonly kind: "report";
  /** The repository's id. */
  readonly repoId: number;
  /** The job's id, which names its run and attempt. */
  readonly job: number;
}

/**
 * A registered runner (its raw `ghn_` token verified by auth). The rows decide and the claim only
 * narrows: take and finish check `runner` and `owner` against their own rows and refuse a queue not
 * in `queues`.
 */
interface ClaimsRunner {
  readonly kind: "runner";
  /** The registration id: its RunnerQueue's address. */
  readonly runner: string;
  /** The owning account's id. */
  readonly owner: number;
  /** The queues it may take from, from the registration row at verify (at most MAX_CLAIMS_QUEUES). */
  readonly queues: readonly string[];
}

/**
 * A pack grant (repo-packs.md): repo's word that the engine may serve one call or job on one
 * repository's storage. The read, keep and forget lists travel in the body; `digest` binds them.
 */
interface ClaimsPacks {
  readonly kind: "packs";
  readonly purpose: PacksPurpose;
  /** The principal the call serves; null for repo's own work. */
  readonly for: number | null;
  /** The repository's storage key. */
  readonly repo: string;
  /** The one prefix it may write; null for none. */
  readonly write: string | null;
  /** b64url SHA-256 of the body's lists. */
  readonly digest: string;
}

/**
 * What may ride in a service claim's `on`: auth's principal seal (a principal or a runner) or repo's
 * job claims. Each is verified by its own row of KIND_KEYS, so a job nested there is still repo's
 * service ring's alone and lives at most MAX_JOB_CLAIMS_MS.
 */
type ClaimsSealed = ClaimsPrincipal | ClaimsRunner | ClaimsJob;

/** The kinds of ClaimsSealed: what a service claim's `on` may be. */
const SEALED_KINDS: readonly ClaimsSealed["kind"][] = [
  "user",
  "agent",
  "connector",
  "runner",
  "job",
];

/** A service claim acting on a principal's seal or a job's claims, as signed: verbatim. */
interface ClaimsServiceOnSub {
  readonly kind: "service";
  readonly purpose: string;
  readonly on: string;
}

/** A service claim for a signed-out caller, as signed. */
interface ClaimsServiceAnonymousSub {
  readonly kind: "service";
  readonly purpose: string;
  readonly anonymous: true;
}

/** A service claim for a principal by id (background work), as signed. */
interface ClaimsServiceForSub {
  readonly kind: "service";
  readonly purpose: string;
  readonly for: number;
}

/** A service claim as signed: exactly one of `on`, `anonymous` or `for`. */
type ClaimsServiceSub =
  | ClaimsServiceOnSub
  | ClaimsServiceAnonymousSub
  | ClaimsServiceForSub;

/** Who a service claim acts for, opened: a principal or job by its verified seal, no one, or an id. */
type ClaimsActing =
  | {
      readonly kind: "on";
      /**
       * The inner seal's claims, verified by its kind's row of KIND_KEYS: a principal or runner
       * against auth's principal ring, a job against repo's service ring.
       */
      readonly claims: ClaimsSealed;
      /** The seal, verbatim, so the callee can pass it on in its own service claims. */
      readonly seal: string;
    }
  | { readonly kind: "anonymous" }
  | {
      readonly kind: "for";
      /** The principal's id: the callee checks that principal's authority now. */
      readonly id: number;
    };

/** A service claim, opened: the calling Worker's purpose, and who it acts for. */
interface ClaimsService {
  readonly kind: "service";
  readonly purpose: string;
  readonly acting: ClaimsActing;
}

/** What a payload's `sub` says, as signed. */
type ClaimsSub =
  | ClaimsPrincipal
  | ClaimsJob
  | ClaimsReport
  | ClaimsRunner
  | ClaimsPacks
  | ClaimsServiceSub;

/** What a claim says, opened: as signed, but a service claim's principal opened too. */
type Claims =
  | ClaimsPrincipal
  | ClaimsJob
  | ClaimsReport
  | ClaimsRunner
  | ClaimsPacks
  | ClaimsService;

/** A seal's signed payload. */
interface ClaimsSealPayload {
  readonly v: typeof SEAL_VERSION;
  /** The Worker that signed it. */
  readonly iss: IssuerName;
  /** Which key of its ring. */
  readonly kid: string;
  readonly sub: ClaimsSub;
  /** The Workers it may be presented at, by role; 1 to MAX_SEAL_AUD. */
  readonly aud: readonly IssuerName[];
  /** Expiry, ms since the epoch: the signing isolate's clock plus at most the kind's lifetime. */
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

/** One ring's public keys, by kid. */
type ClaimsRingKeys = ReadonlyMap<string, ClaimsKey>;

/**
 * Every public key a verifier holds: auth's principal ring (PRINCIPAL_PUBLIC_KEYS) and each
 * issuer's service ring (SERVICE_PUBLIC_KEYS).
 */
interface ClaimsIssuerKeys {
  readonly principal: ClaimsRingKeys;
  readonly service: ReadonlyMap<IssuerName, ClaimsRingKeys>;
}

/** What opening a claim takes: the keys, the Worker it's presented at, and the time. */
interface ClaimsOpenParams {
  readonly keys: ClaimsIssuerKeys;
  /** The callee Worker's own role. */
  readonly self: IssuerName;
  /** ms since the epoch. */
  readonly now: number;
  /** The request's method and path, for a refusal's log line only. Undefined: a seal from a body. */
  readonly route?: string | undefined;
}

/** What getAuthClaims takes: as opening, with the clock read at the call when `now` is undefined. */
interface ClaimsAuthParams {
  readonly keys: ClaimsIssuerKeys;
  readonly self: IssuerName;
  readonly now?: number | undefined;
  /**
   * Whether this request is one a stopped principal may still make, beside a GET or HEAD: one that
   * only reads, or saves its work (a route's `whileStopped`, route-table.ts). Undefined: none is.
   */
  readonly whileStopped?:
    | ((method: string, path: string) => boolean)
    | undefined;
}

/**
 * What a route that takes service claims accepts: from which issuers, for which purpose. Each
 * Worker's exported route table declares it beside the route's subrequest bound (route-table.ts),
 * and the handler passes the same value to requireService.
 */
interface ClaimsAccept {
  readonly iss: readonly IssuerName[];
  readonly purpose: string;
}

/** A seal's signing input, formatted: the encoded payload, and the bytes the signature covers. */
interface ClaimsSigningInput {
  /** `v2.<b64url(payload)>`. */
  readonly encoded: string;
  readonly bytes: Uint8Array<ArrayBuffer>;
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

/** A pack grant's lists, as they travel in the call's body beside the grant. */
interface ClaimsPacksScope {
  /** Keys the engine may read. */
  readonly read: readonly string[];
  /** Keys it must keep (not delete) while it works. */
  readonly keys: readonly string[];
  /** Keys it must forget (drop from its cache) before it serves. */
  readonly forget: readonly string[];
}

/**
 * The digest a pack grant carries for its body's lists: b64url SHA-256 of the canonical JSON of
 * exactly `{read, keys, forget}`. repo signs it into the grant and the engine computes it from the
 * body, so neither can take lists the other didn't mean. Key order doesn't matter; the order within
 * each list does (a list is the caller's order, and isn't sorted), as do duplicates.
 */
async function packsDigest(scope: ClaimsPacksScope): Promise<string> {
  const text = canonicalJson({
    read: scope.read,
    keys: scope.keys,
    forget: scope.forget,
  });
  return b64url(
    new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text))),
  );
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

/** The row of KIND_KEYS a kind falls under. */
function kindRow(kind: (ClaimsSub | Claims)["kind"]): ClaimsKindRow {
  switch (kind) {
    case "user":
    case "agent":
    case "connector":
      return "principal";
    case "job":
    case "report":
    case "runner":
    case "packs":
    case "service":
      return kind;
  }
}

/** Who may sign claims of `kind`: its ring, issuers and lifetime (KIND_KEYS). */
function keysOf(kind: (ClaimsSub | Claims)["kind"]): ClaimsKindKeys {
  return KIND_KEYS[kindRow(kind)];
}

/** Whether `iss`, signing with its `ring`, may state claims of `kind` (KIND_KEYS). */
function mayState(
  iss: IssuerName,
  ring: ClaimsRing,
  kind: (ClaimsSub | Claims)["kind"],
): boolean {
  const row = keysOf(kind);
  return row.ring === ring && row.iss.includes(iss);
}

/** How long claims of `kind` may live, ms. */
function lifetimeOf(kind: (ClaimsSub | Claims)["kind"]): number {
  return keysOf(kind).lifetime;
}

/**
 * The longest any seal `iss` signs with its `ring` may live, ms: how long after it stops signing with
 * a key its seals can still be presented (a key rotation's wait before the old public key goes).
 */
function longestLifetime(iss: IssuerName, ring: ClaimsRing): number {
  let longest = 0;
  for (const row of Object.values(KIND_KEYS))
    if (row.ring === ring && row.iss.includes(iss))
      longest = Math.max(longest, row.lifetime);
  return longest;
}

function isIssuerName(value: unknown): value is IssuerName {
  return ISSUER_NAMES.some((name) => name === value);
}

// ---- Parsing ----

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Whether `value` has no key outside `keys`: a claim's shape is fixed, so an unknown key refuses it. */
function hasOnly(
  value: Record<string, unknown>,
  keys: readonly string[],
): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

function isId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** A grant version: 0 (the agent's construction) or more. */
function isGrantVersion(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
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

function isPacksPurpose(value: unknown): value is PacksPurpose {
  return PACKS_PURPOSES.some((purpose) => purpose === value);
}

function isAudience(value: unknown): value is IssuerName[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= MAX_SEAL_AUD &&
    value.every((name) => isIssuerName(name)) &&
    new Set(value).size === value.length
  );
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

/** The keys of each wire shape: a claim with any other is refused. */
const TOKEN_KEYS = [
  "id",
  "scopes",
  "repos",
  "refs",
  "paths",
  "expiresAt",
  "agentsOrg",
] as const;
const PRINCIPAL_KEYS = [
  "kind",
  "id",
  "login",
  "owner",
  "chain",
  "token",
  "credential",
  "session",
  "grantVersion",
  "stopped",
] as const;
const JOB_KEYS = ["kind", "repoId", "run", "job", "attempt", "perms"] as const;
const REPORT_KEYS = ["kind", "repoId", "job"] as const;
const RUNNER_KEYS = ["kind", "runner", "owner", "queues"] as const;
const PACKS_KEYS = [
  "kind",
  "purpose",
  "for",
  "repo",
  "write",
  "digest",
] as const;
const SERVICE_ACTING_KEYS = ["on", "anonymous", "for"] as const;
const SERVICE_KEYS = ["kind", "purpose", ...SERVICE_ACTING_KEYS] as const;
const PAYLOAD_KEYS = ["v", "iss", "kid", "sub", "aud", "exp", "rid"] as const;

/** Every key any wire shape here takes (TOKEN_SCOPES for a token's scopes; a job's perms are capped, not checked). */
const KNOWN_KEYS: ReadonlySet<string> = new Set<string>([
  ...TOKEN_KEYS,
  ...PRINCIPAL_KEYS,
  ...JOB_KEYS,
  ...RUNNER_KEYS,
  ...PACKS_KEYS,
  ...SERVICE_KEYS,
  ...PAYLOAD_KEYS,
  // A credential's and a chain link's (parseCredential, parseChain).
  "app",
  "via",
  "viaApp",
  "expiresAt",
  "madeSignedIn",
  "opened",
  "at",
  "by",
]);

/**
 * Whether `value` holds a key no shape here takes, at any depth: what a later release's seal would,
 * as against known keys in a forbidden shape. A token's scopes are checked against TOKEN_SCOPES; a
 * job's perms aren't, since capPerms drops what it doesn't know.
 */
function unknownKeyIn(value: unknown): boolean {
  if (Array.isArray(value)) return value.some((item) => unknownKeyIn(item));
  if (!isRecord(value)) return false;
  return Object.entries(value).some(([key, item]) => {
    if (!KNOWN_KEYS.has(key)) return true;
    if (key === "perms") return false;
    if (key === "scopes" && isRecord(item))
      return Object.keys(item).some((name) => !TOKEN_SCOPES.includes(name));
    return unknownKeyIn(item);
  });
}

/** A token's limits, every field present: one missing is a seal that doesn't open, not a wider token. */
function parseToken(value: unknown): ClaimsToken | undefined {
  if (!isRecord(value) || !hasOnly(value, TOKEN_KEYS) || !isName(value.id))
    return undefined;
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
    paths === undefined ||
    !(value.expiresAt === null || isId(value.expiresAt)) ||
    !(value.agentsOrg === null || isId(value.agentsOrg))
  )
    return undefined;
  return {
    id: value.id,
    scopes,
    repos,
    refs,
    paths,
    expiresAt: value.expiresAt,
    agentsOrg: value.agentsOrg,
  };
}

/**
 * Whether `p` is an agent on its own token: a token it was given, its session's token (`session`),
 * or that session's browser cookie (`browser`), which is the same authority as the session's token.
 * Every gate that admits "an agent on its own token" asks this, so no gate weighs the kinds itself
 * and a new kind can't be forgotten in one. What outlasts a session is refused apart, by the seal's
 * `session` (auth's requireNotSession).
 */
function isOwnAgentToken(p: ClaimsPrincipal): boolean {
  return (
    p.kind === "agent" &&
    (p.credential.kind === "token" ||
      p.credential.kind === "session" ||
      p.credential.kind === "browser")
  );
}

/** A principal's credential, or undefined: an absent or unknown one never reads as signed in. */
function parseCredential(value: unknown): ClaimsCredential | undefined {
  if (!isRecord(value)) return undefined;
  switch (value.kind) {
    case "signed-in":
    case "session":
    case "browser":
      return hasOnly(value, ["kind"]) ? { kind: value.kind } : undefined;
    case "connector":
      return hasOnly(value, ["kind", "app"]) && isName(value.app)
        ? { kind: "connector", app: value.app }
        : undefined;
    case "instance-restore":
      return hasOnly(value, ["kind", "restore"]) && isName(value.restore)
        ? { kind: "instance-restore", restore: value.restore }
        : undefined;
    case "token":
      return hasOnly(value, [
        "kind",
        "id",
        "expiresAt",
        "madeSignedIn",
        "opened",
        "via",
        "viaApp",
      ]) &&
        isName(value.id) &&
        (value.expiresAt === null || isId(value.expiresAt)) &&
        (value.madeSignedIn === undefined || value.madeSignedIn === true) &&
        (value.opened === undefined || value.opened === true) &&
        (value.via === undefined || isName(value.via)) &&
        (value.viaApp === undefined ||
          (value.via !== undefined && isId(value.viaApp)))
        ? {
            kind: "token",
            id: value.id,
            expiresAt: value.expiresAt,
            ...(value.madeSignedIn === true ? { madeSignedIn: true } : {}),
            ...(value.opened === true ? { opened: true } : {}),
            ...(typeof value.via === "string" ? { via: value.via } : {}),
            ...(typeof value.viaApp === "number"
              ? { viaApp: value.viaApp }
              : {}),
          }
        : undefined;
    default:
      return undefined;
  }
}

/** A principal's stop: undefined for none, null for one that can't be read. */
function parseStopped(value: unknown): ClaimsStopped | undefined | null {
  if (value === undefined) return undefined;
  return isRecord(value) &&
    hasOnly(value, ["at", "by"]) &&
    typeof value.at === "number" &&
    Number.isSafeInteger(value.at) &&
    value.at >= 0 &&
    typeof value.by === "string" &&
    value.by !== "" &&
    value.by.length <= MAX_LOGIN
    ? { at: value.at, by: value.by }
    : null;
}

function parsePrincipal(
  value: Record<string, unknown>,
  kind: ClaimsPrincipalKind,
): ClaimsPrincipal | undefined {
  const token = value.token === null ? null : parseToken(value.token);
  const credential = parseCredential(value.credential);
  // An agent's is required and a number; anyone else's is null. Undefined: neither, refused.
  const grantVersion =
    kind === "agent"
      ? isGrantVersion(value.grantVersion)
        ? value.grantVersion
        : undefined
      : value.grantVersion === null
        ? null
        : undefined;
  // Absent is not stopped; there and unreadable is refused, never read as absent.
  const stopped = parseStopped(value.stopped);
  // As its owner is: without one, nothing says where an agent's grant is.
  const owner =
    kind === "agent"
      ? isId(value.owner)
        ? value.owner
        : undefined
      : value.owner === null
        ? null
        : undefined;
  if (
    !hasOnly(value, PRINCIPAL_KEYS) ||
    !isId(value.id) ||
    !isName(value.login) ||
    owner === undefined ||
    !isIds(value.chain) ||
    value.chain.length > MAX_CLAIMS_CHAIN ||
    token === undefined ||
    credential === undefined ||
    !(value.session === null || isName(value.session)) ||
    grantVersion === undefined ||
    stopped === null
  )
    return undefined;
  return {
    kind,
    id: value.id,
    login: value.login,
    owner,
    chain: value.chain,
    token,
    credential,
    session: value.session,
    grantVersion,
    ...(stopped === undefined ? {} : { stopped }),
  };
}

function parseJob(value: Record<string, unknown>): ClaimsJob | undefined {
  if (
    !hasOnly(value, JOB_KEYS) ||
    !isId(value.repoId) ||
    !isId(value.run) ||
    !isId(value.job) ||
    !isId(value.attempt) ||
    !isRecord(value.perms)
  )
    return undefined;
  return {
    kind: "job",
    repoId: value.repoId,
    run: value.run,
    job: value.job,
    attempt: value.attempt,
    perms: capPerms(value.perms),
  };
}

function parseReport(value: Record<string, unknown>): ClaimsReport | undefined {
  if (!hasOnly(value, REPORT_KEYS) || !isId(value.repoId) || !isId(value.job))
    return undefined;
  return { kind: "report", repoId: value.repoId, job: value.job };
}

function parseRunner(value: Record<string, unknown>): ClaimsRunner | undefined {
  if (
    !hasOnly(value, RUNNER_KEYS) ||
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

function parsePacks(value: Record<string, unknown>): ClaimsPacks | undefined {
  if (
    !hasOnly(value, PACKS_KEYS) ||
    !isPacksPurpose(value.purpose) ||
    !(value.for === null || isId(value.for)) ||
    !isName(value.repo) ||
    utf8Length(value.repo) > MAX_PACKS_KEY_BYTES ||
    !(
      value.write === null ||
      (isName(value.write) && utf8Length(value.write) <= MAX_PACKS_KEY_BYTES)
    ) ||
    typeof value.digest !== "string" ||
    !PACKS_DIGEST.test(value.digest)
  )
    return undefined;
  return {
    kind: "packs",
    purpose: value.purpose,
    for: value.for,
    repo: value.repo,
    write: value.write,
    digest: value.digest,
  };
}

/** A service claim as signed: its purpose and exactly one of `on`, `anonymous` or `for`. */
function parseService(
  value: Record<string, unknown>,
): ClaimsServiceSub | undefined {
  const { purpose } = value;
  if (
    !hasOnly(value, SERVICE_KEYS) ||
    typeof purpose !== "string" ||
    !CLAIMS_PURPOSE.test(purpose) ||
    SERVICE_ACTING_KEYS.filter((key) => key in value).length !== 1
  )
    return undefined;
  // Whatever kind rides in `on`, signing held it to the principal seal's bound (job claims included).
  if (
    typeof value.on === "string" &&
    isSeal(value.on) &&
    value.on.length <= MAX_PRINCIPAL_SEAL_BYTES
  )
    return { kind: "service", purpose, on: value.on };
  if (value.anonymous === true)
    return { kind: "service", purpose, anonymous: true };
  if (isId(value.for)) return { kind: "service", purpose, for: value.for };
  return undefined;
}

/**
 * A principal's claims as JSON carries them between objects (repo's fork loan, read as its caller),
 * if they have a seal's principal shape: the same parser, so nothing passes that a seal's wouldn't.
 */
function parsePrincipalClaims(value: unknown): ClaimsPrincipal | undefined {
  if (!isRecord(value)) return undefined;
  const k = value.kind;
  return k === "user" || k === "agent" || k === "connector"
    ? parsePrincipal(value, k)
    : undefined;
}

/** A signed payload's sub, if it has a kind's shape. */
function parseSub(value: unknown): ClaimsSub | undefined {
  if (!isRecord(value)) return undefined;
  switch (value.kind) {
    case "user":
    case "agent":
    case "connector":
      return parsePrincipal(value, value.kind);
    case "job":
      return parseJob(value);
    case "report":
      return parseReport(value);
    case "runner":
      return parseRunner(value);
    case "packs":
      return parsePacks(value);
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
    !hasOnly(value, PAYLOAD_KEYS) ||
    typeof value.exp !== "number" ||
    !Number.isSafeInteger(value.exp) ||
    typeof value.rid !== "string" ||
    !isAudience(value.aud)
  )
    return undefined;
  const sub = parseSub(value.sub);
  if (sub === undefined) return undefined;
  if (sub.kind === "packs" && canonicalJson(value.aud) !== '["engine"]')
    return undefined;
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

// ---- Opening ----

/** A refused claim: 401 with `type` saying why, so the caller's log does. */
function refused(type: string, message: string): HttpError {
  return new HttpError({ status: 401, type, message });
}

/** Seconds a seal refused for a changeover says to wait: a deploy's Workers change over in minutes. */
const CHANGEOVER_RETRY_S = 5;

/**
 * A seal this Worker can't open yet, as a deploy or a key rotation would leave it for a few minutes
 * (another version, a key not listed here yet, a key under a verified signature that this parser
 * doesn't know): 503 with Retry-After and `type` saying why, never a 401 that would end a session.
 */
function changeover(type: string, message: string): HttpError {
  return new HttpError({
    status: 503,
    type,
    message: message + "; retry shortly",
    retryAfter: CHANGEOVER_RETRY_S,
  });
}

/** Whether `token` is a seal of any version rather than a raw token (SEAL_PREFIX). */
function isSeal(token: string): boolean {
  return ANY_SEAL_PREFIX.test(token);
}

/** A seal taken apart, nothing in it trusted yet. */
interface ClaimsUnverified {
  /** The payload's base64url, as signed. */
  readonly encoded: string;
  readonly signature: Uint8Array<ArrayBuffer>;
  readonly payload: Record<string, unknown>;
}

/** `token`'s payload, decoded but not verified: what picks the key, and nothing else. */
function readUnverified(token: string): ClaimsUnverified {
  if (!isSeal(token)) throw refused("claims-invalid", "The token isn't a seal");
  if (!token.startsWith(SEAL_PREFIX))
    throw changeover(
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
  let payload: unknown;
  try {
    payload = JSON.parse(decoder.decode(body));
  } catch {
    throw refused("claims-invalid", "The seal's payload isn't JSON");
  }
  if (!isRecord(payload))
    throw refused("claims-invalid", "The seal's payload isn't one");
  if (payload.v !== SEAL_VERSION)
    throw changeover(
      "claims-version",
      "The seal's version isn't " + String(SEAL_VERSION),
    );
  return { encoded, signature, payload };
}

/** The kind a payload's sub names, before anything is verified: it picks the ring. */
function unverifiedKind(
  payload: Record<string, unknown>,
): (ClaimsSub | Claims)["kind"] | undefined {
  const sub = payload.sub;
  if (!isRecord(sub)) return undefined;
  switch (sub.kind) {
    case "user":
    case "agent":
    case "connector":
    case "job":
    case "report":
    case "runner":
    case "packs":
    case "service":
      return sub.kind;
    default:
      return undefined;
  }
}

/**
 * `token` verified: its signature against the key its kind's ring and its `iss` and `kid` name,
 * its shape, lifetime, expiry and audience; a service claim's `on` not yet opened. `nested` limits
 * the kinds taken to SEALED_KINDS, what may ride in a service claim's `on`.
 */
async function verifySeal(
  token: string,
  params: ClaimsOpenParams,
  nested: boolean,
): Promise<ClaimsSealPayload> {
  try {
    return await verifyKnownSeal(token, params, nested);
  } catch (error) {
    // A seal already past its expiry is expired, whatever else: a changeover's 503 would have its
    // holder retry a seal that will never open instead of renewing it. Saying so unverified admits
    // nothing.
    const thrown =
      error instanceof HttpError &&
      error.status === 503 &&
      pastExpiry(token, params.now)
        ? refused("claims-expired", "The seal has expired")
        : error;
    if (thrown instanceof HttpError) logRefusal(token, params, nested, thrown);
    throw thrown;
  }
}

/** Most seal refusals one isolate logs a minute; past it, one line says how many went unlogged. */
const REFUSALS_LOGGED_PER_MINUTE = 20;
const refusalLog = { minute: 0, logged: 0, skipped: 0 };

/**
 * One line for a seal this Worker refused (401) or couldn't open yet (503), so a failure leaves a
 * trace in the Worker's logs: the Worker, which check failed (`type`) and why, and what the seal
 * claims of itself, read unverified: its kind, issuer, key id and audience. Never the seal, which
 * opens a session while it lives. What it claims is the caller's to write, so each is cut short and
 * kept to printable characters. At most REFUSALS_LOGGED_PER_MINUTE lines a minute per isolate, so a
 * burst can't flood the logs; the next line says how many were skipped.
 */
function logRefusal(
  token: string,
  params: ClaimsOpenParams,
  nested: boolean,
  error: HttpError,
): void {
  const minute = Math.floor(params.now / 60_000);
  if (minute !== refusalLog.minute) {
    if (refusalLog.skipped > 0)
      console.warn(
        `claims: ${String(refusalLog.skipped)} more seal refusals at ${params.self} went unlogged`,
      );
    refusalLog.minute = minute;
    refusalLog.logged = 0;
    refusalLog.skipped = 0;
  }
  if (refusalLog.logged >= REFUSALS_LOGGED_PER_MINUTE) {
    refusalLog.skipped += 1;
    return;
  }
  refusalLog.logged += 1;
  const said = claimedOf(token);
  console.warn(
    `claims: ${params.self} refused a${nested ? " nested" : ""} seal on ${shown(params.route, 128)}, ${String(error.status)} ${error.type ?? "?"}: ${error.message}` +
      ` (kind ${said.kind}, id ${said.id}, login ${said.login}, purpose ${said.purpose}, iss ${said.iss}, kid ${said.kid}, aud ${said.aud})`,
  );
}

/** `v` for a log line: printable ASCII only, cut to `max` ("-" when absent or not a string). */
function shown(v: unknown, max = 64): string {
  if (typeof v === "number" && Number.isSafeInteger(v)) return String(v);
  return typeof v === "string" && v !== ""
    ? v.replace(/[^\x20-\x7e]/g, "?").slice(0, max)
    : "-";
}

/**
 * What a seal says of itself, read unverified, each shown(): its kind, the principal's id and login
 * (or a service claim's purpose), issuer, key id and audience.
 */
function claimedOf(token: string): {
  kind: string;
  id: string;
  login: string;
  purpose: string;
  iss: string;
  kid: string;
  aud: string;
} {
  const body = unb64url(token.split(".")[1] ?? "");
  let payload: unknown;
  try {
    payload = body === undefined ? undefined : JSON.parse(decoder.decode(body));
  } catch {
    payload = undefined;
  }
  const said: Record<string, unknown> = isRecord(payload) ? payload : {};
  const sub: Record<string, unknown> = isRecord(said.sub) ? said.sub : {};
  const aud = said.aud;
  return {
    kind: shown(sub.kind),
    id: shown(sub.id),
    login: shown(sub.login),
    purpose: shown(sub.purpose),
    iss: shown(said.iss),
    kid: shown(said.kid),
    aud: Array.isArray(aud)
      ? shown(aud.filter((a) => typeof a === "string").join(","))
      : shown(aud),
  };
}

/** Whether `token`'s payload, read without verifying, states an `exp` already past the skew. */
function pastExpiry(token: string, now: number): boolean {
  const body = unb64url(token.split(".")[1] ?? "");
  if (body === undefined) return false;
  try {
    const payload: unknown = JSON.parse(decoder.decode(body));
    return (
      isRecord(payload) &&
      typeof payload.exp === "number" &&
      now > payload.exp + CLAIMS_SKEW_MS
    );
  } catch {
    return false;
  }
}

/** verifySeal before the expiry check that overrides a changeover. */
async function verifyKnownSeal(
  token: string,
  params: ClaimsOpenParams,
  nested: boolean,
): Promise<ClaimsSealPayload> {
  const { encoded, signature, payload } = readUnverified(token);
  const { iss, kid } = payload;
  const kind = unverifiedKind(payload);
  if (kind === undefined)
    throw refused("claims-invalid", "The seal's claims have no kind");
  const row = keysOf(kind);
  if (!isIssuerName(iss) || typeof kid !== "string")
    throw refused("claims-issuer", "The seal names no issuer or key");
  if (nested && !SEALED_KINDS.some((k) => k === kind))
    throw refused(
      "claims-issuer",
      "A service claim acts on a principal's, a runner's or a job's seal, not " +
        kind +
        " claims",
    );
  // Which ring and issuer may state this kind decides which key is looked for: a principal is
  // never checked against a service ring, so one signed with any service key fails here or at the
  // signature, whatever its kid.
  if (!row.iss.includes(iss))
    throw refused("claims-issuer", iss + " may not state " + kind + " claims");
  // An issuer whose ring this Worker doesn't list at all isn't one it hears from: refused. A key
  // missing from a ring it does list is a rotation that hasn't reached this Worker yet.
  const ring =
    row.ring === "principal"
      ? params.keys.principal
      : params.keys.service.get(iss);
  if (ring === undefined)
    throw refused("claims-issuer", "This Worker lists no keys for " + iss);
  const key = ring.get(kid);
  if (key === undefined)
    throw changeover(
      "claims-issuer",
      "The seal's key isn't one this Worker lists for " + iss,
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
  // Signed by a key this Worker lists, so made by our own issuer: a key no shape here knows is the
  // next release's, still changing over. Known keys in a shape they may not take (an authority field
  // on a principal, two of a service claim's on, anonymous and for) are refused: no deploy clears
  // those.
  const opened = parsePayload(payload, iss, kid);
  if (opened === undefined)
    throw unknownKeyIn(payload)
      ? changeover(
          "claims-invalid",
          "The seal's payload has a key this Worker doesn't know",
        )
      : refused("claims-invalid", "The seal's payload isn't one");
  if (params.now > opened.exp + CLAIMS_SKEW_MS)
    throw refused("claims-expired", "The seal has expired");
  if (opened.exp - lifetimeOf(kind) > params.now + CLAIMS_SKEW_MS)
    throw refused("claims-invalid", "The seal lives longer than its kind may");
  if (!opened.aud.includes(params.self))
    throw refused(
      "claims-audience",
      "The seal isn't addressed to " + params.self,
    );
  return opened;
}

/** `sub` as what a service claim's `on` may be (verifySeal's `nested` already held it so). */
function sealedOf(sub: ClaimsSub): ClaimsSealed {
  switch (sub.kind) {
    case "user":
    case "agent":
    case "connector":
    case "runner":
    case "job":
      return sub;
    default:
      throw refused(
        "claims-issuer",
        "A service claim's seal isn't a principal's, a runner's or a job's",
      );
  }
}

/**
 * `token` opened against `keys` at the Worker `self` at `now`: its issuer and claims, or an
 * HttpError thrown (401, or 503 with Retry-After for a changeover), its `type` saying why:
 * - `claims-version`: a seal of another version (its prefix, or its payload's `v`), as 503
 *   (`changeover`): the next release's;
 * - `claims-invalid`: not a seal, malformed, a signature that doesn't verify, known keys in a shape
 *   they may not take (two of a service claim's `on`, `anonymous` and `for`), or an `exp` further
 *   ahead than its kind's lifetime; as 503, a verified payload with a key no shape here takes (the
 *   next release's, or an authority field on a principal: refused either way);
 * - `claims-issuer`: a kind its issuer or ring may not state (KIND_KEYS), or an issuer this Worker
 *   lists no ring for; as 503, a key missing from a ring it lists (a rotation not here yet);
 * - `claims-expired`: past its `exp` and the skew, ahead of any 503;
 * - `claims-audience`: not addressed to `self`.
 * A service claim's `on` is opened the same way, by its own kind's row (a principal or runner
 * auth's principal ring's, a job repo's service ring's), so it too must be unexpired and addressed
 * to `self`, and its refusal is the claim's; any other kind there is `claims-issuer`. It assumes nothing of where
 * the token came from: a header (getAuthClaims) or a JSON body (a pack grant), whose route bounds
 * its size. Pure: no calls and no state, so what interleaves at its crypto awaits can't change its
 * answer.
 */
async function openClaims(
  token: string,
  params: ClaimsOpenParams,
): Promise<ClaimsOpened> {
  const opened = await verifySeal(token, params, false);
  const { iss, sub } = opened;
  if (sub.kind !== "service") return { iss, claims: sub };
  const base = { kind: "service", purpose: sub.purpose } as const;
  if ("on" in sub) {
    const inner = await verifySeal(sub.on, params, true);
    return {
      iss,
      claims: {
        ...base,
        acting: { kind: "on", claims: sealedOf(inner.sub), seal: sub.on },
      },
    };
  }
  if ("anonymous" in sub)
    return { iss, claims: { ...base, acting: { kind: "anonymous" } } };
  return { iss, claims: { ...base, acting: { kind: "for", id: sub.for } } };
}

/**
 * The claims of `request`, for the Worker `params.self`. No Authorization: undefined, a caller with
 * no claims (a route that takes none, or one that refuses with requireService). A Bearer seal: its
 * issuer and claims, or an HttpError 401 (openClaims; one over MAX_SEAL_BYTES is `claims-invalid`,
 * unopened). Anything else, a raw token or another scheme: HttpError 401 `raw-token`, since only
 * auth reads raw tokens, and an edge reading one as no claims would turn a forgotten seal into a
 * signed-out read.
 *
 * A stopped principal's, bare or on a front's service claim, opens only for a GET or HEAD, or a
 * request `params.whileStopped` lets through: HttpError 403 `agent-stopped` otherwise. Here, so a
 * new route or Worker refuses it until its table says otherwise.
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
  const opened = await openClaims(token, {
    keys: params.keys,
    self: params.self,
    now: params.now ?? Date.now(),
    route: request.method + " " + new URL(request.url).pathname,
  });
  const stopped = stoppedPrincipal(opened.claims);
  if (
    stopped?.stopped !== undefined &&
    request.method !== "GET" &&
    request.method !== "HEAD" &&
    params.whileStopped?.(request.method, new URL(request.url).pathname) !==
      true
  )
    throw stoppedRefusal(stopped.login, stopped.stopped);
  return opened;
}

/** The stopped principal `claims` are for: themselves, or the one a service claim acts on. */
function stoppedPrincipal(claims: Claims): ClaimsPrincipal | undefined {
  const c =
    claims.kind === "service" && claims.acting.kind === "on"
      ? claims.acting.claims
      : claims;
  return (c.kind === "user" || c.kind === "agent" || c.kind === "connector") &&
    c.stopped !== undefined
    ? c
    : undefined;
}

/** What a stopped agent hears for anything but reading and saving its work (getAuthClaims, repo's can()). */
function stoppedRefusal(login: string, stopped: ClaimsStopped): HttpError {
  return new HttpError({
    status: 403,
    type: "agent-stopped",
    message:
      stopped.by +
      " stopped you at " +
      new Date(stopped.at).toISOString().replace(/\.\d+Z$/, "Z") +
      ". You can read, and save your work to a new branch under ended/" +
      login.toLowerCase() +
      "/ in a repository you can write to. Everything else waits until you're started again",
  });
}

/**
 * `opened`'s service claims, if an issuer in `accept.iss` stated them for `accept.purpose`. No
 * claims at all: HttpError 401 `claims-missing`. Other claims, issuer or purpose: 403
 * `service-refused`. The endpoint still checks who the claim acts for against its own rows.
 */
function requireService(
  opened: ClaimsOpened | undefined,
  accept: ClaimsAccept,
): ClaimsService {
  if (opened === undefined)
    throw refused("claims-missing", "This endpoint takes service claims");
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

/**
 * The job `opened` states, if it names repository `repoId`: a job token opened at a front (its
 * claims a job) or a service claim acting `on` one (at repo). The callee resolved `repoId` itself,
 * so a job for another repository is refused here, before its permissions are read:
 * - no claims at all: 401 `claims-missing`, as requireService;
 * - claims, but not a job's: 403 `job-required` (the caller is known, and isn't a job);
 * - a job for another repository: 403 `job-repo`.
 * It checks neither the job's state (repo's rows: an ended job is refused there) nor which Worker
 * stated a service claim (requireService).
 */
function requireJobFor(
  opened: ClaimsOpened | undefined,
  repoId: number,
): ClaimsJob {
  if (opened === undefined)
    throw refused("claims-missing", "This endpoint takes a job's claims");
  const { claims } = opened;
  const job =
    claims.kind === "service"
      ? claims.acting.kind === "on"
        ? claims.acting.claims
        : undefined
      : claims;
  if (job === undefined || job.kind !== "job")
    throw new HttpError({
      status: 403,
      type: "job-required",
      message: "This endpoint takes a job's claims",
    });
  if (job.repoId !== repoId)
    throw new HttpError({
      status: 403,
      type: "job-repo",
      message:
        "This job's token is for repository " +
        String(job.repoId) +
        ", not " +
        String(repoId),
    });
  return job;
}

/**
 * The running job a request reports for: its report claims, presented as they are (never through a
 * service claim, so no front can act on them). `job` is the path's:
 * - no claims at all: 401 `claims-missing`;
 * - claims, but not a report's: 403 `report-required`;
 * - another repository's or another job's: 403 `report-other`.
 * Whether the job is still going is the callee's row's to say.
 */
function requireReportFor(
  opened: ClaimsOpened | undefined,
  repoId: number,
  job: number,
): ClaimsReport {
  if (opened === undefined)
    throw refused(
      "claims-missing",
      "This endpoint takes a job's report claims",
    );
  const { claims } = opened;
  if (claims.kind !== "report")
    throw new HttpError({
      status: 403,
      type: "report-required",
      message: "This endpoint takes a job's report claims",
    });
  if (claims.repoId !== repoId || claims.job !== job)
    throw new HttpError({
      status: 403,
      type: "report-other",
      message: "These claims are for another job",
    });
  return claims;
}

/**
 * Compare an agent's seal with `current`, the version the agent's home Tenant answered (system-design.md,
 * "An agent's grant is read from rows"). Both directions refuse:
 * - older: 401 `grant-stale`. The seal predates a narrowing the Tenant already holds. A front that gets
 *   it drops its cached seal (claims-cache.ts `forget`) and asks auth for a fresh one, once.
 * - newer: 503 `grant-pending`, with Retry-After. auth has narrowed (or widened) the grant but the Tenant
 *   hasn't received it yet, so the Tenant's grant may be the wider one. Fail closed until delivery
 *   catches up (platform-lead, 2026-12-14): the agent waits; it never keeps reach that was taken away.
 * A service claim acting `on` a seal is checked by that seal; everything else (people, connectors,
 * runners, jobs, nested or not, anonymous and `for` work) has no grant, and passes.
 */
/** How long a front waits before retrying a `grant-pending` refusal: auth's delivery retries are this order. */
const GRANT_PENDING_RETRY_S = 2;

function checkGrantVersion(claims: Claims, current: number): void {
  if (!isGrantVersion(current))
    throw new HttpError({
      status: 500,
      message: "A grant version is a non-negative integer",
    });
  const sealed =
    claims.kind === "service"
      ? claims.acting.kind === "on"
        ? claims.acting.claims
        : undefined
      : claims;
  if (
    sealed === undefined ||
    sealed.kind !== "agent" ||
    sealed.grantVersion === null ||
    sealed.grantVersion === current
  )
    return;
  if (sealed.grantVersion > current)
    throw new HttpError({
      status: 503,
      type: "grant-pending",
      message:
        "This agent's grant version " +
        String(sealed.grantVersion) +
        " hasn't reached its home yet (at " +
        String(current) +
        "); retry shortly",
      retryAfter: GRANT_PENDING_RETRY_S,
    });
  throw refused(
    "grant-stale",
    "This seal's grant version " +
      String(sealed.grantVersion) +
      " is older than the agent's " +
      String(current),
  );
}

/**
 * A seal's `exp`, read without verifying it: for a front caching the seal auth just answered with
 * (claims-cache.ts), which trusts auth's answer and verifies nothing. Undefined for a token that
 * isn't a v2 seal.
 */
function sealExpiry(token: string): number | undefined {
  try {
    const { payload } = readUnverified(token);
    return typeof payload.exp === "number" && Number.isSafeInteger(payload.exp)
      ? payload.exp
      : undefined;
  } catch {
    return undefined;
  }
}

/** The `kid` a seal names, read without verifying (for a log saying which key): undefined when unreadable. */
function sealKid(token: string): string | undefined {
  try {
    const { payload } = readUnverified(token);
    return typeof payload.kid === "string" ? payload.kid : undefined;
  } catch {
    return undefined;
  }
}

// ---- Keys ----

/** A configuration that can't be read: every call fails closed with a 500 that names it. */
function badConfig(message: string): HttpError {
  return new HttpError({ status: 500, type: "claims-config", message });
}

/** A public JWK's x, if it is an Ed25519 one (`{kty: "OKP", crv: "Ed25519", x}`). */
function publicX(jwk: unknown): string | undefined {
  return isRecord(jwk) &&
    jwk.kty === "OKP" &&
    jwk.crv === "Ed25519" &&
    isName(jwk.x) &&
    jwk.d === undefined
    ? jwk.x
    : undefined;
}

/** One ring's public keys from `{kid: publicJwk}`, `name` saying where in config it is. */
async function importPublicRing(
  name: string,
  ring: unknown,
): Promise<ClaimsRingKeys> {
  if (!isRecord(ring)) throw badConfig(name + " isn't an object of kids");
  const keys = new Map<string, ClaimsKey>();
  for (const [kid, jwk] of Object.entries(ring)) {
    const x = publicX(jwk);
    if (!CLAIMS_KID.test(kid) || x === undefined)
      throw badConfig(name + "." + kid + " isn't an Ed25519 public JWK");
    keys.set(
      kid,
      await crypto.subtle.importKey(
        "jwk",
        { kty: "OKP", crv: "Ed25519", x },
        { name: "Ed25519" },
        false,
        ["verify"],
      ),
    );
  }
  return keys;
}

function parseConfig(name: string, json: string): unknown {
  try {
    return JSON.parse(json);
  } catch {
    throw badConfig(name + " isn't JSON");
  }
}

const imported = new Map<string, Promise<ClaimsIssuerKeys>>();

/**
 * Every public key a verifier holds, from its two vars (secrets.md): `principal`, the
 * PRINCIPAL_PUBLIC_KEYS var, `{kid: publicJwk}`; `service`, the SERVICE_PUBLIC_KEYS var, `{issuer:
 * {kid: publicJwk}}`, keyed by role. publicJwk is `{kty: "OKP", crv: "Ed25519", x}`; a private one
 * (with `d`) is refused, since a var is readable. An issuer not listed verifies nothing. Cached per
 * pair of strings, set before the first await so concurrent first calls share one import; a failure
 * (HttpError 500 `claims-config`) isn't kept.
 */
function importIssuerKeys(
  principal: string,
  service: string,
): Promise<ClaimsIssuerKeys> {
  const cacheKey = JSON.stringify([principal, service]);
  const cached = imported.get(cacheKey);
  if (cached !== undefined) return cached;
  const promise = (async () => {
    const principalRing = await importPublicRing(
      "PRINCIPAL_PUBLIC_KEYS",
      parseConfig("PRINCIPAL_PUBLIC_KEYS", principal),
    );
    const services = parseConfig("SERVICE_PUBLIC_KEYS", service);
    if (!isRecord(services))
      throw badConfig("SERVICE_PUBLIC_KEYS isn't an object of issuers");
    const serviceRings = new Map<IssuerName, ClaimsRingKeys>();
    for (const [iss, ring] of Object.entries(services)) {
      if (!isIssuerName(iss))
        throw badConfig("SERVICE_PUBLIC_KEYS names no issuer " + iss);
      serviceRings.set(
        iss,
        await importPublicRing("SERVICE_PUBLIC_KEYS." + iss, ring),
      );
    }
    return { principal: principalRing, service: serviceRings };
  })();
  imported.set(cacheKey, promise);
  void promise.catch(() => imported.delete(cacheKey));
  return promise;
}

export type {
  Claims,
  ClaimsAccept as Accept,
  ClaimsActing as Acting,
  ClaimsAuthParams as AuthParams,
  ClaimsIssuerKeys as IssuerKeys,
  ClaimsJob as Job,
  ClaimsKey as Key,
  ClaimsKindKeys as KindKeys,
  ClaimsKindRow as KindRow,
  ClaimsOpened as OpenedClaims,
  ClaimsOpenParams as OpenParams,
  ClaimsPacks as Packs,
  ClaimsPacksScope as PacksScope,
  ClaimsPrincipal as Principal,
  ClaimsCredential as Credential,
  ClaimsPrincipalKind as PrincipalKind,
  ClaimsRing as Ring,
  ClaimsRingKeys as RingKeys,
  ClaimsRunner as Runner,
  ClaimsSealed as Sealed,
  ClaimsStopped as Stopped,
  ClaimsSealPayload as SealPayload,
  ClaimsService as Service,
  ClaimsServiceAnonymousSub as ServiceAnonymousSub,
  ClaimsServiceForSub as ServiceForSub,
  ClaimsServiceOnSub as ServiceOnSub,
  ClaimsServiceSub as ServiceSub,
  ClaimsSigningInput as SigningInput,
  ClaimsSub as Sub,
  ClaimsToken as Token,
  IssuerName,
  JobPerm,
  JobPerms,
  PacksPurpose,
};
export {
  isOwnAgentToken,
  longestLifetime,
  CLAIMS_KID,
  CLAIMS_MS,
  CLAIMS_PURPOSE,
  CLAIMS_SKEW_MS,
  ISSUER_NAMES,
  JOB_PERMISSIONS,
  KIND_KEYS,
  MAX_CLAIMS_CHAIN,
  MAX_CLAIMS_KID,
  MAX_CLAIMS_NAME,
  MAX_TOKEN_NAME,
  MAX_CLAIMS_PURPOSE,
  MAX_CLAIMS_QUEUES,
  MAX_GRANT_PATHS,
  MAX_GRANT_REFS,
  MAX_GRANT_REPOS,
  MAX_JOB_CLAIMS_MS,
  MAX_LOGIN,
  MAX_NORMALIZED_PATTERN,
  MAX_PACKS_CLAIMS_MS,
  MAX_PACKS_KEY_BYTES,
  MAX_PATH,
  MAX_PATTERN,
  MAX_PRINCIPAL_SEAL_BYTES,
  MAX_SEAL_AUD,
  MAX_SEAL_BYTES,
  MAX_TOKEN_PATH_BYTES,
  MAX_TOKEN_PATHS,
  MAX_TOKEN_REF_BYTES,
  MAX_TOKEN_REFS,
  MAX_TOKEN_REPOS,
  PACKS_AUD,
  PACKS_DIGEST,
  PACKS_PURPOSES,
  PATTERN_SHORT_PREFIX,
  PRINCIPAL_KEYS as PRINCIPAL_CLAIM_KEYS,
  SEALED_KINDS,
  SEAL_PREFIX,
  SEAL_VERSION,
  GRANT_PERMISSIONS,
  INSTANCE_PERMISSIONS,
  TOKEN_PERMISSIONS,
  permissionsOfToken,
  viaOf,
  viaAppOf,
  newTokenAppId,
  TOKEN_SCOPES,
  canonicalJson,
  capPerms,
  checkGrantVersion,
  GRANT_PENDING_RETRY_S,
  formatSeal,
  getAuthClaims,
  stoppedRefusal,
  parsePrincipalClaims,
  importIssuerKeys,
  isIssuerName,
  isSeal,
  lifetimeOf,
  mayState,
  openClaims,
  packsDigest,
  requireReportFor,
  requireJobFor,
  requireService,
  sealExpiry,
  sealKid,
  sealSigningInput,
};
