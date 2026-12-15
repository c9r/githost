// The engine Worker's contracts (program projects/platform/notebooks/design/repo-packs.md): what
// repo sends EngineDomain and EngineService, what they answer, what the Container sends EngineEgress,
// and the pack-job report repo's queue consumer receives. Types only, until the bodies land; each
// route's request and response are in test/fixtures/, which callers' tests replay.
//
// Authority is a pack grant: a claims v2 seal of kind "packs" (plat-record's @githost/lib/claims),
// issued by repo alone, for one repository and one purpose. Its variable part (the prefixes it may
// read, the live packs, the packs to forget) travels beside it in the body as a GrantScope, and
// the seal carries their digest, so the seal's size is fixed and no list meets a header's limit.
// Every route verifies the seal and the digest before anything else.

import type {
  DurableObjectNamespace,
  Fetcher,
  ReadableStream,
} from "@cloudflare/workers-types";

/** What a grant is for: one call's kind of work. */
export type Purpose = "fetch" | "push" | "code" | "job";

/**
 * The seal's subject (lib's "packs" kind; issuer repo, audience engine). Lifetime: a job's ≤ 6 h,
 * any other ≤ 10 min, which the engine checks beyond the verifier's cap.
 */
export interface PacksClaim {
  kind: "packs";
  purpose: Purpose;
  /** The principal the call serves; null for repo's own work (jobs, collection). */
  for: number | null;
  /** The repository's storage key: the prefix its packs live under. */
  repo: string;
  /** The one prefix the call may write under (the repository's own), or null: read only. */
  write: string | null;
  /** b64url SHA-256 of the scope's canonical JSON (grantDigest): binds the lists to the seal. */
  digest: string;
}

/** The grant's lists, in the body beside the seal. */
export interface GrantScope {
  /** Prefixes the call may read: the repository's own, a fork's ancestors', a search page's. */
  read: string[];
  /** The repository's live packs, oldest first: what the engine serves from. */
  keys: string[];
  /**
   * Packs a rewrite replaced whose engine copies aren't confirmed gone: the engine retires each
   * and tombstones its key before serving the call, and echoes them in `forgotten`.
   */
  forget: string[];
}

/** A seal and its scope: what every call to the engine carries. */
export interface Granted {
  /** `v2.<payload>.<signature>` (lib's wire format), of kind "packs". */
  grant: string;
  scope: GrantScope;
}

/** What every EngineDomain response says besides its own answer: the forget keys it retired. */
export interface Forgotten {
  forgotten: string[];
}

/**
 * A framed body: a 4-byte big-endian length, that many bytes of JSON (`head`), then the payload's
 * bytes untouched (a git request, a pack). Receive, upload-pack, import parts and egress writes use
 * it, so the grant never rides a header and the payload is never copied.
 */
export interface Framed<Head> {
  head: Head;
  body: ReadableStream<Uint8Array> | null;
}

// --- EngineDomain (one per repository storage key; the DO starts and fronts the Container) ---

/** The engine's sizing inputs (today's x-githost-objects, x-githost-max-objects; engine-size.ts). */
export interface Sizing {
  objects: number;
  bytes: number;
}

/** One ref update of a push, as git parsed it from the command list (old or new all zeros: create, delete). */
export interface Command {
  ref: string;
  old: string;
  new: string;
}

/**
 * POST /receive-pack: framed; the head is this, the body the pack bytes alone (git parsed the
 * command list, plat-d1). The engine derives what it derived from the parsed list before: the tips
 * to check, the updates to check for force pushes and merges (protect.rs), the refs whose changed
 * paths are wanted (overlap.rs), and push hooks' and path grants' wants.
 */
export interface ReceiveHead extends Granted, Sizing {
  /** Key to store the pushed pack under in R2: under the grant's `write` prefix. */
  key: string;
  commands: Command[];
  /** The most objects this engine's class holds; null: no limit (engine-size.ts). */
  maxObjects: number | null;
  /** The default branch and its tip: what new branches compare against; null: unborn. */
  head: { ref: string; oid: string } | null;
  /** The repository's push-hook matchers, when it has a registration; null: none. */
  hooks: HookSpec | null;
  /** A path-limited writer's scopes (pathgrant.rs Spec: `{s: paths[][]}`), for one only. */
  pathGrant: { s: string[][] } | null;
}

/** Push hooks' matchers (pushhooks.rs Spec): at most the registration's caps, checked at registration. */
export interface HookSpec {
  m: {
    /** Globs from the root (`*` within a segment, `**` across); empty: every path. */
    p: string[];
    /** Wants the old and new text of the paths it covers. */
    c: boolean;
    /** A built-in (keep-comments), whose glob steps are its own. */
    b: boolean;
  }[];
}

/** One pushed tip's kind, and a tag's peeled target. */
export interface TipInfo {
  oid: string;
  kind: string;
  peeled: string | null;
  workflows?: boolean | undefined;
}

/**
 * POST /receive-pack's answer: today's ReceiveRes (crates/engine/src/main.rs), and Forgotten; or a
 * push the engine's class can't hold (409): repo restarts the engine a class up and asks the client
 * to push again (engine-size.ts).
 */
export type ReceiveAnswer =
  | ({ kind: "received" } & ReceiveResult)
  | { kind: "too-large"; error: string; needsObjects: number };
export interface ReceiveResult extends Forgotten {
  /** The push's refusal, in the client's words; null: accepted. */
  error: string | null;
  stored: boolean;
  objects: number;
  bytes: number;
  /** Objects of the new pack that earlier packs already hold. */
  duplicates: number;
  tips: TipInfo[];
  /** The listed packs the checks found a referenced object or a tip in (a rewrite since: stale). */
  used: string[];
  /** Every commit in the pack, uncut. */
  commits: string[];
  /** What a fetch must have for this pack to stream whole (cut.rs); absent: it can't. */
  cut?: { bottom: string[]; heads: string[] } | undefined;
  /**
   * Provenance: the pack's distinct valid Agent-Session URLs, sorted, at most 20
   * (session.rs MAX_DISTINCT). `sessions_truncated`: there were more. The full set is in the
   * trailers of `commits`, which code reads (`commit`, `commits`) return per commit.
   */
  sessions?: string[] | undefined;
  sessions_truncated?: boolean | undefined;
  /** Trailers that failed the session rule, ignored. */
  sessions_ignored?: number | undefined;
  /** Per update (not creations or deletions): force push and merge checks (protect.rs). */
  protected?: ProtectCheck[] | undefined;
  /** Per pushed branch (and refs/for into the default branch): the paths it changes (overlap.rs). */
  paths?: TipPaths[] | undefined;
  /** Push hooks' inputs (pushhooks.rs), which repo hands the hooks leaf; absent: nothing to say. */
  hooks?: HookChanges | undefined;
  /** Path grants: per checked branch, what it introduces outside the writer's scopes (pathgrant.rs). */
  paths_outside?: PathsOutside[] | undefined;
}

/**
 * One update's force-push and merge check. `merges` null: not every commit could be checked, and
 * `limit` is the cap the walk stopped at; a rule that needs it fails closed (refuses), never passes.
 */
export interface ProtectCheck {
  ref: string;
  forced: boolean;
  merges: boolean | null;
  limit?: number | undefined;
}

/**
 * One branch's changed paths, sorted, at most 200 (overlap.rs PATHS); null: unknown (out of budget).
 * `truncated`: there were more; the whole set is a code read (`compare` of the update's old and new).
 */
export interface TipPaths {
  ref: string;
  paths: string[] | null;
  truncated?: boolean | undefined;
  /** Paths this push set back to the default tip's version: the branch no longer changes them. */
  reverted?: string[] | undefined;
  /** Each reported path's [before, after] object id, the zero id where there's no file: paths, then reverted. */
  oids?: [string, string][] | undefined;
}

/** What push hooks need (pushhooks.rs Answer). */
export interface HookChanges {
  /** Per pushed branch with a change any matcher covers. */
  refs?: HookRefChanges[] | undefined;
  /** The default branch's `.githost/`, when this push changes it. */
  githost?: HookGithost | undefined;
}
/**
 * One branch's changes the matchers cover, at most 1,000 paths (pushhooks.rs PATHS). `cut` names
 * the matchers (by index) some of whose paths were left out; repo fails closed on a cut matcher
 * (the hook's verdict is refused, not guessed), so nothing is decided on a partial list.
 */
export interface HookRefChanges {
  ref: string;
  changes: HookChange[];
  cut?: number[] | undefined;
}
export interface HookChange {
  path: string;
  /** `A`, `M`, `D`, or `R` (an exact rename from `from`). */
  status: "A" | "M" | "D" | "R";
  from?: string | undefined;
  old_oid?: string | undefined;
  new_oid?: string | undefined;
  /** The matchers (by index) that cover this path. */
  m: number[];
  /** The sides' text, for content matchers. */
  old?: string | undefined;
  new?: string | undefined;
  /** A side a content matcher wanted and didn't get: a cut, on which repo fails closed. */
  omitted?: "size" | "total" | "unreadable" | undefined;
  /** A side isn't text: no text for it, and not a cut. */
  binary?: boolean | undefined;
}
export interface HookGithost {
  /** The default branch. */
  ref: string;
  /** The new `.githost` tree's id; absent: the push removes `.githost/`. */
  tree?: string | undefined;
  /** Whether the push changes anything outside `.githost/` too. */
  outside: boolean;
  register?:
    | { oid: string; source?: string | undefined; error?: string | undefined }
    | undefined;
  /** `.githost/config`, parsed (config.rs); absent: no config file. */
  config?: { [k: string]: unknown } | undefined;
}

/**
 * One branch's path-grant check. `outside`: the first 5 paths (sorted) outside the writer's
 * scopes, of `count` in all; any makes repo refuse the push, so the rest are only for the message
 * (the whole set is a code read: `compare`). `unknown`: couldn't tell; repo refuses.
 */
export interface PathsOutside {
  ref: string;
  outside?: string[] | undefined;
  count?: number | undefined;
  unknown?: boolean | undefined;
}

/** POST /upload-pack: framed; the head is this, the body the client's upload-pack request. */
export interface UploadPackHead extends Granted {
  /** `<tag oid>:<peeled oid>` for include-tag. */
  tags: string[];
  /** deepen-not's resolved commits. */
  deepenNot: string[];
  protocol: 0 | 2;
}

/**
 * POST /upload-pack's answer, as today's engine gives it: the whole git response, or the protocol
 * lines before the pack with the pack stored under a temporary key (EngineService tmp).
 */
export type UploadPackResult =
  | { kind: "whole"; body: ReadableStream<Uint8Array> }
  | {
      kind: "tmp";
      /** The git-encoded protocol lines before the pack. */
      lines: Uint8Array;
      key: string;
      bytes: number;
      /** 0: no side-band; 1: side-band; 2: side-band-64k. */
      sideband: 0 | 1 | 2;
    };

/**
 * POST /code/:action: a read the Container answers from the repository's packs. The actions and
 * their parameters are today's (crates/engine/src/code.rs and api.rs, ARCHITECTURE.md "Engine: code
 * reads"), copied as they are; the body is the grant and the action's own JSON object.
 */
export type CodeAction =
  | "tree"
  | "blob"
  | "diff"
  | "rawdiff"
  | "commits"
  | "log"
  | "history"
  | "commit"
  | "contents"
  | "blobs"
  | "object"
  | "blame"
  | "compare"
  | "archive"
  | "highlight"
  | "readme"
  | "branches"
  | "record"
  | "workflows"
  | "merge"
  | "tags"
  | "mergeability"
  | "hunks"
  | "suggest"
  | "dirs"
  | "tree-delta"
  | "push-hooks"
  | "search";
export interface CodeRequest extends Granted {
  action: CodeAction;
  /**
   * The action's own parameters, as today's body has them less `repo` and `packs`, which the
   * grant now carries (its `repo`, its scope's `keys`; a search page's repositories, its `read`).
   */
  params: { [k: string]: unknown };
}
/**
 * An action's answer: JSON, or a stream (blob, archive) with its content type. Each action's JSON
 * is today's, typed where its callers read it (apps/gateway/src/code/, fetch/, pulls/); those types
 * move into this file action by action as their callers port, so no caller reads `value` untyped.
 */
export type CodeResult =
  | { kind: "json"; status: number; value: unknown }
  | {
      kind: "stream";
      status: number;
      type: string;
      body: ReadableStream<Uint8Array>;
    };

/** A Container job: repo's pack maintenance, reported by queue (PackJobReport). */
export type Job =
  /** Merge `merge` (of the live `keys`) into one pack stored under `key`. */
  | { kind: "repack"; merge: string[]; key: string }
  /** Reachability from `roots`: each live pack's live, unreachable and duplicated bytes. */
  | { kind: "scan"; roots: string[] }
  /** Copy `pack`'s live entries into a new pack under `key`. */
  | { kind: "rewrite"; pack: string; roots: string[]; key: string };

/** What each job answers, in its report (today's engine JSON). */
export interface RepackResult {
  key: string;
  objects: number;
  bytes: number;
}
export interface ScanResult {
  packs: {
    key: string;
    bytes: number;
    /** Bytes of entries reachable and held by no older pack. */
    live: number;
    /** Bytes of entries nothing reaches. */
    unreachable: number;
    /** Entries an older pack holds (exact). */
    duplicates: number;
  }[];
  reachable: number;
  /** Roots the engine couldn't find. */
  missing: number;
}
/** `objects: 0`: nothing of the pack is live, nothing stored. */
export interface RewriteResult extends RepackResult {
  /** Reachable entries left to an older pack holding them: the copy has no cut then. */
  deduplicated: number;
}

/**
 * POST /adopt: bring objects from another repository of the network into this one (a fork's pull
 * request head into its base; a parent's branch into a fork). A `push` grant whose `read` holds the
 * source's prefix. Synchronous: the caller waits on it (forks.rs adopt).
 */
export interface AdoptRequest extends Granted, Sizing {
  /** The repository the head lives in, and its live packs. */
  source: string;
  from: string[];
  head: string[];
  /** This repository's tips: what's reachable from them is left out. */
  have: string[];
  /** Must be an ancestor of `head[0]` (fast-forward), if given; else nothing is stored. */
  ancestor: string | null;
  /** Key for the new pack, under the grant's write prefix. */
  key: string;
}
/** `objects: 0`: nothing new, nothing stored. */
export interface AdoptResult extends Forgotten {
  key: string;
  objects: number;
  bytes: number;
  duplicates: number;
  commits: string[];
  fastForward: boolean;
}

/** POST /jobs: start one; the engine answers 202 once it has it, and reports by queue. */
export interface JobRequest extends Granted, Sizing {
  /** repo's pack_jobs row: echoed in the report, which repo checks against the row. */
  job_id: string;
  job: Job;
}
export interface JobAccepted extends Forgotten {
  job_id: string;
}

/** POST /warm: start the Container ahead of a push (prewarm.ts). 204. */
export interface WarmRequest extends Granted, Sizing {}

/** POST /import: an import's upload, once its parts are in R2 (imports.ts): index and check it. */
export interface ImportRequest extends Granted, Sizing {
  /** The upload's key, under the grant's write prefix. */
  key: string;
}
/** Today's import answer. */
export interface ImportResult extends Forgotten {
  error: string | null;
  stored: boolean;
  objects: number;
  bytes: number;
  tips: TipInfo[];
  refs: { name: string; oid: string }[];
}

// --- EngineService (WorkerEntrypoint, stateless: R2's single writer besides the Container) ---

/** POST /packs/concat: the scope's `keys` back to back as one pack, no inflation. ≤ 8 keys. */
export interface ConcatRequest extends Granted {
  /** The packs to stream, a subset of the scope's keys, oldest first; their summed object count. */
  packs: string[];
  objects: number;
}

/** POST /packs/delete: collection, of keys under the grant's write prefix only. ≤ 1,000. */
export interface DeleteRequest extends Granted {
  keys: string[];
}

/** POST /packs/list: one page of the orphan sweep under the grant's write prefix. */
export interface ListRequest extends Granted {
  cursor: string | null;
}
export interface ListPage {
  objects: { key: string; uploaded: number; size: number }[];
  cursor: string | null;
}

/** POST /imports, /imports/:id/parts/:n, /imports/:id/complete, /imports/:id/abort: an import's multipart upload, a part (≤ 64 MiB) per call. */
export interface ImportStart extends Granted {
  key: string;
}
export interface ImportUpload {
  id: string;
  key: string;
}
export interface ImportPart {
  n: number;
  etag: string;
}

// --- The pack-job report (Workers Queue githost-pack-jobs, engine → repo) ---

/**
 * What the Container reports when a job ends, sent unsigned (the queue binding authenticates it;
 * plat-d1, design/secrets.md). repo's consumer rechecks `job_id` against its pack_jobs row.
 */
export interface PackJobReport {
  /** The repository's storage key, which names its RepoDomain. */
  repo: string;
  job_id: string;
  kind: Job["kind"];
  /** The job's answer, or why it failed. */
  result:
    | { ok: true; kind: "repack"; value: RepackResult }
    | { ok: true; kind: "scan"; value: ScanResult }
    | { ok: true; kind: "rewrite"; value: RewriteResult }
    | { ok: false; error: string };
}

// --- EngineEgress (WorkerEntrypoint, props {repo}: the Container's only way out) ---

/**
 * Every call the Container makes to `http://internal/…` carries the grant it was handed, framed
 * (head, then bytes for a write). EngineEgress checks the seal, that its `repo` is the props'
 * repository, and the key against the scope: reads under `read`, writes under `write`.
 */
export interface EgressHead extends Granted {
  key: string;
}
/** The egress routes, as the Container calls them. */
export type EgressRoute =
  /** A pack or index from R2 (GET today), streamed back. */
  | { method: "POST"; path: "/internal/packs/get" }
  /** A pack to R2, framed: head, then the bytes. */
  | { method: "POST"; path: "/internal/packs/put" }
  /** Multipart for a large pack: create, part, complete. */
  | { method: "POST"; path: "/internal/packs/multipart" }
  /** An import's upload, read back. */
  | { method: "POST"; path: "/internal/imports/get" }
  /** A job's end: to the queue as a PackJobReport. */
  | { method: "POST"; path: "/internal/jobs" };

// --- Access: what callers hold (backend: a namespace binding and a token) ---

/** repo's access to EngineDomain (bound under its class name, config/workers.ts). */
export interface DomainAccess {
  EngineDomain: DurableObjectNamespace;
}
/** repo's access to EngineService. */
export interface ServiceAccess {
  EngineService: Fetcher;
}

// --- The typed clients (engine-client.ts implements them once lib lands; repo calls them) ---

/** EngineDomain, addressed by the grant's repository (getByName(repo)). */
export interface EngineDomainClient {
  /** POST /receive-pack; `pack` is the pack bytes after the command list. */
  receivePack(
    access: DomainAccess,
    head: ReceiveHead,
    pack: ReadableStream<Uint8Array> | null,
  ): Promise<ReceiveAnswer>;
  /** POST /upload-pack; `request` is the client's upload-pack request, untouched. */
  uploadPack(
    access: DomainAccess,
    head: UploadPackHead,
    request: ReadableStream<Uint8Array>,
  ): Promise<UploadPackResult & Forgotten>;
  /** POST /code/:action. */
  code(access: DomainAccess, req: CodeRequest): Promise<CodeResult>;
  /** POST /jobs: 202 once accepted; the result comes as a PackJobReport. */
  startJob(access: DomainAccess, req: JobRequest): Promise<JobAccepted>;
  /** POST /adopt. */
  adopt(access: DomainAccess, req: AdoptRequest): Promise<AdoptResult>;
  /** POST /import. */
  importPack(access: DomainAccess, req: ImportRequest): Promise<ImportResult>;
  /** POST /warm. */
  warm(access: DomainAccess, req: WarmRequest): Promise<void>;
}

/** EngineService. */
export interface EngineServiceClient {
  /** POST /packs/concat: the pack stream. */
  concat(
    access: ServiceAccess,
    req: ConcatRequest,
  ): Promise<ReadableStream<Uint8Array>>;
  /** POST /packs/tmp {grant, scope, key}: the engine-built pack's stream; the object goes once read or cancelled. */
  tmp(
    access: ServiceAccess,
    req: Granted & { key: string },
  ): Promise<ReadableStream<Uint8Array>>;
  deleteKeys(
    access: ServiceAccess,
    req: DeleteRequest,
  ): Promise<{ deleted: number }>;
  list(access: ServiceAccess, req: ListRequest): Promise<ListPage>;
  importStart(access: ServiceAccess, req: ImportStart): Promise<ImportUpload>;
  importPart(
    access: ServiceAccess,
    req: Granted & ImportUpload & { n: number },
    part: ReadableStream<Uint8Array>,
  ): Promise<ImportPart>;
  importComplete(
    access: ServiceAccess,
    req: Granted & ImportUpload & { parts: ImportPart[] },
  ): Promise<{ key: string; bytes: number }>;
  importAbort(
    access: ServiceAccess,
    req: Granted & ImportUpload,
  ): Promise<void>;
}
