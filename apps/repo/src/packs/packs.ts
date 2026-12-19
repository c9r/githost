// The pack aspect's contracts (program projects/platform/notebooks/design/repo-packs.md): what git
// sends repo to serve the git protocol, and what repo answers. git owns the protocol (pkt-lines, v0
// and v2 advertisement, negotiation, side-band, report-status); repo sees structured data and pack
// bytes (settled with plat-d1, 2026-12-14). git calls RepoService only; RepoService resolves the
// repository in D1 and forwards to its RepoDomain (system-design.md's paths table). The surfaces'
// code reads (web, api, mcp) take the same path: RepoService authorizes in the Repo DO and calls
// the engine, so no surface holds a pack grant. Types only, until the bodies land; each call's
// request and answer are in test/fixtures/packs/, which callers' tests replay.

import type { Fetcher, ReadableStream } from "@cloudflare/workers-types";
import type { DomainStreamStub } from "@githost/lib/domain-fetch-stream";
import type { RefusalCode } from "@githost/lib/http-error";
import type {
  CodeActions,
  CodeResult,
  CodeStreams,
  CheckResult,
  Job,
} from "@githost/engine/contract";

/**
 * What git holds to call repo: RepoService alone (config/workers.ts: git binds no Domain and no
 * D1). RepoService resolves the repository's name in D1 and forwards to its RepoDomain.
 */
export interface GitAccess {
  RepoService: Fetcher;
  /**
   * git's service claim (lib's claims v2, iss git), stating whom the call serves: the principal
   * git authenticated, or anonymous. Never the client's own credential or a raw seal it sent.
   */
  claim: string;
}

/** The repository as git has it, from the URL; RepoService resolves it. */
export interface RepoName {
  owner: string;
  name: string;
}

/**
 * A refusal, which git turns into its status: `auth` → 401 with WWW-Authenticate (an anonymous
 * request for a private or missing repository: git clients send credentials only after one);
 * `not-found` → 404, the same for a missing repository and one the principal can't read;
 * `forbidden` → 403 (a reader pushing). `grant-stale`: the claim's principal seal is older than
 * the principal's current state (auth's), so the caller gets a fresh seal from auth and makes the
 * call once more; a second one is the client's 401. Any call can answer it, since access can change
 * between the advertisement and the fetch or push; in a stream, only as the first line.
 * `grant-pending`: the seal is newer than the home Tenant's copy of the grant (lib's two-sided
 * check), so the caller waits `retryAfter` seconds and makes the same call again, bounded, without
 * verifying again; when it still is, the client's 503 with Retry-After. A refusal
 * is an answer, so RepoService sends it 200 (refs' whole body, or a stream's first line); anything
 * not 2xx is an error, which the client throws as HttpError.
 */
export interface Refused {
  refused: "auth" | "not-found" | "forbidden" | "grant-stale" | "grant-pending";
  message: string;
  /** Seconds to wait before the same call again: `grant-pending`'s. */
  retryAfter?: number | undefined;
}

// --- RepoService POST /git/refs ---

export interface RefsRequest {
  repo: RepoName;
  service: "upload-pack" | "receive-pack";
  protocol: 0 | 2;
  /** ls-refs' ref-prefix arguments; absent: all. */
  refPrefixes?: string[] | undefined;
  /** ls-refs' symrefs, peel and unborn arguments (v0 always has symrefs and peeled tags). */
  symrefs: boolean;
  peel: boolean;
  unborn: boolean;
}

export interface Ref {
  name: string;
  oid: string;
  /** A tag's peeled target, when asked (peel). */
  peeled?: string | undefined;
  /** A symbolic ref's target, when asked (symrefs). */
  symref?: string | undefined;
}

export interface RefsResult {
  /** HEAD: its target ref, and that ref's oid, or null when unborn. */
  head: { target: string; oid: string | null };
  refs: Ref[];
  /** Capabilities repo decides for this repository (push-options, atomic); git adds its own. */
  capabilities: string[];
}

// --- RepoService POST /git/fetch: the whole fetch, piped back (system-design.md's clone table) ---

/**
 * The request's JSON head (framed: a 4-byte big-endian length, the head, then the client's
 * upload-pack request bytes untouched, which the engine needs when it answers).
 */
export interface FetchHead {
  repo: RepoName;
  protocol: 0 | 2;
  wants: string[];
  haves: string[];
  shallow: string[];
  /** deepen <n>; null: none. */
  deepen: number | null;
  /** deepen-since, seconds since the epoch; null: none. */
  deepenSince: number | null;
  /** deepen-not refs, as the client named them. */
  deepenNot: string[];
  filter: string | null;
  /** v0 `done`, or v2's `done` argument. */
  done: boolean;
  /** The client's capabilities (v0) or arguments that change the answer (v2: include-tag, ofs-delta, thin-pack, no-progress, sideband-all). */
  caps: string[];
}

/**
 * The answer: NDJSON head lines, then, after `{pack: true}`, the raw pack. git renders each:
 * `error` as ERR, `stream`'s negotiation itself, `engine`'s `bytes` of git-encoded lines verbatim,
 * progress on band 2, and the pack on band 1 (or the band `engine` names).
 */
export type FetchLine =
  /** Only as the first line. */
  | Refused
  | { error: string }
  | {
      stream: {
        /** The haves repo found common, in order; ACK lines are git's to write. */
        acks: string[];
        ready: boolean;
        /** shallow / unshallow lines' oids. */
        shallowInfo: { shallow: string[]; unshallow: string[] };
      };
    }
  /** The engine's own protocol lines follow: `bytes` of them, then `{pack}` or the end. */
  | { engine: { bytes: number; sideband: 0 | 1 | 2 } }
  | { progress: string }
  /**
   * The pack follows. `bytes`, when repo knows it (a concat of stored packs), is its whole length:
   * git counts what it relays, and a stream that ends short of it is cut short, never a clean end.
   */
  | { pack: true; bytes?: number | undefined };

// --- RepoService POST /git/receive ---

/** One ref update, as git parsed it from the command list. */
export interface Command {
  ref: string;
  old: string;
  new: string;
}

/**
 * The request's JSON head (framed: a 4-byte big-endian length, the head, then the raw pack bytes;
 * git refuses a head over 1 MB). RepoService checks the claim, its seal's version included, and
 * resolves the repository before it reads a byte past the head, so a refusal (`grant-stale` too)
 * comes before the pack is consumed and git can replay what it buffered.
 */
export interface ReceiveHead {
  repo: RepoName;
  commands: Command[];
  /** The client's Content-Length (commands and pack), or null when it sent the body chunked. */
  declared: number | null;
  options: {
    atomic: boolean;
    pushOptions: string[];
    quiet: boolean;
    /** The client's agent capability, for the log. */
    agent: string | null;
  };
}

/**
 * The answer: NDJSON, streamed. `progress` lines (indexing, push hooks' output) become band 2
 * (`remote:`), and the last line is the report, which git encodes as report-status on band 1.
 */
export type ReceiveLine =
  /** Only as the first line. */
  | Refused
  | { progress: string }
  | {
      report: {
        /** "ok", or why unpacking failed. */
        unpack: string;
        refs: (
          | { ref: string; ok: true }
          /** `code`: which refusal, for the pusher's program (RefusalCode); git gets it as a line. */
          | { ref: string; error: string; code?: RefusalCode | undefined }
        )[];
        /**
         * What the push should tell the pusher (other work on the paths it changed): ≤ 4 lines of
         * ≤ 200 characters, then the link's line, written on band 2 (`remote:`) before
         * report-status, quiet or not. git replaces control characters with "?".
         */
        messages?: string[];
        /**
         * Where to read the rest, a page under the repository's own (git writes the line as
         * `<text>: <origin>/<owner>/<name><path>`, the name as the client pushed to it).
         */
        link?: { text: string; path: string };
        /**
         * The pull requests a push to refs/for opened or updated, one line each after the messages
         * and before the link, written as `link` is (≤ MAX_PROPOSALS of them), and what a push that
         * took commits back says of them. `root`: the path is under the site's own root (its docs),
         * not the repository's.
         */
        links?: { text: string; path: string; root?: true | undefined }[];
      };
    };

// --- The typed client (packs-client.ts implements it once lib lands; git calls it) ---

export interface PacksClient {
  /** RepoService POST /git/refs. */
  refs(access: GitAccess, req: RefsRequest): Promise<RefsResult | Refused>;
  /** RepoService POST /git/fetch: the head lines and the pack, as they come. */
  fetch(
    access: GitAccess,
    head: FetchHead,
    request: ReadableStream<Uint8Array>,
  ): Promise<ReadableStream<Uint8Array>>;
  /** RepoService POST /git/receive: NDJSON ReceiveLine, as it comes. */
  receive(
    access: GitAccess,
    head: ReceiveHead,
    pack: ReadableStream<Uint8Array> | null,
  ): Promise<ReadableStream<Uint8Array>>;
}

// --- RepoService POST /code/:action: the surfaces' code reads ---

/**
 * What web, api and mcp hold to read code: RepoService, and their service claim (as GitAccess).
 * RepoService is only fetched (code-client.ts, fetchDomainStream), so any stub that fetches will do.
 */
export interface SurfaceAccess {
  RepoService: DomainStreamStub;
  /** The surface's service claim (lib's claims v2, iss web, api or mcp) for whom it serves. */
  claim: string;
}

/**
 * A code read: RepoService resolves the repository, the Repo DO authorizes the claim's principal to
 * read it, resolves refs named in `params` and fills in what is Repo state (branch and tag tips,
 * the default branch, protection), and EngineDomain answers; for commits, log, history, compare
 * and blame the Repo DO joins who pushed each commit. Calls in RepoService: 2 for a JSON action (D1,
 * then the DO, which calls the engine itself), 3 for a stream (D1, the DO's plan, EngineDomain,
 * whose bytes RepoService pipes); 1 in the surface (code-client.ts). Each action's params and answer are the engine's contract's (CodeActions, CodeStreams).
 */
export interface CodeReadRequest<
  A extends keyof CodeActions = keyof CodeActions,
> {
  repo: RepoName;
  action: A;
  params: CodeActions[A]["params"];
  /**
   * The pull request the read is for, on its page: when its head is a fork's, the read's grant
   * borrows the head's packs (forks.md, fork reads). With no base or head (diff, compare,
   * rawdiff), the read is of the pull itself: its head against its base, as GitHub caps a pull's
   * files (3000), commits (250) and text (300 files, 3 MiB). Absent for any other read.
   */
  pull?: number | undefined;
}

/** A streamed read (blob, archive): its params are the engine contract's CodeStreams. */
export interface CodeStreamRequest<
  A extends keyof CodeStreams = keyof CodeStreams,
> {
  repo: RepoName;
  action: A;
  params: CodeStreams[A];
  /**
   * The pull request the read is for, on its page: when its head is a fork's, the read's grant
   * borrows the head's packs (forks.md, fork reads). With no base or head (diff, compare,
   * rawdiff), the read is of the pull itself: its head against its base, as GitHub caps a pull's
   * files (3000), commits (250) and text (300 files, 3 MiB). Absent for any other read.
   */
  pull?: number | undefined;
}

/** A JSON action's answer. */
export interface CodeAnswered<T> {
  ok: true;
  value: T;
}

/**
 * Bytes as a surface reads them: structural, so a surface typechecks in Workers and in a DOM build
 * (web's) alike, and a test can stand one in. Any runtime's ReadableStream<Uint8Array> is one.
 */
export interface CodeBytes {
  getReader(): {
    read(): Promise<{ done: boolean; value?: Uint8Array | undefined }>;
    cancel(reason?: unknown): Promise<void>;
  };
}

/** A streamed action's answer: the bytes, and the blob's or commit's oid, size and resolved ref. */
export type CodeStreamed = { ok: true } & Omit<
  Extract<CodeResult, { kind: "stream" }>,
  "kind" | "body"
> & {
    /** Null only for an archive asked with `head: true`. */
    body: CodeBytes | null;
  };

/**
 * A read the repository could answer but the action couldn't: the engine's `{error}` (404
 * "directory not found", 422 a timeout) or the Repo DO's `{message}` (404 "unknown ref X").
 */
export interface CodeFailed {
  ok: false;
  status: number;
  /** The engine's (a timeout's 422 adds its cap and counts), or the Repo DO's. */
  value: { error: string; [k: string]: unknown } | { message: string };
}

export interface CodeClient {
  /** RepoService POST /code/:action for a JSON action: its answer, a failure, or a refusal (not-found for missing and unreadable alike). */
  read<A extends keyof CodeActions>(
    access: SurfaceAccess,
    req: CodeReadRequest<A>,
  ): Promise<CodeAnswered<CodeActions[A]["answer"]> | CodeFailed | Refused>;
  /** RepoService POST /code/:action for a streamed action (blob, archive). */
  stream<A extends keyof CodeStreams>(
    access: SurfaceAccess,
    req: CodeStreamRequest<A>,
  ): Promise<CodeStreamed | CodeFailed | Refused>;
}

// --- RepoDomain GET /packs/reclaim: reclaim's state, for an administrator (api) ---

/** A listed pack, with what the last scan found in it (null: not scanned since it was listed). */
export interface ReclaimPack {
  key: string;
  bytes: number;
  /** Entries an older pack holds too. */
  duplicates: number;
  /** Bytes reachable that no older pack holds. */
  live: number | null;
  /** Bytes nothing reaches. */
  unreachable: number | null;
  /** Listed hidden: what only kept tips, drafts, decisions and the queue reach. */
  hidden: boolean;
  /** Never streamed whole until reclaim looks: it may hold what a clone mayn't be given. */
  marked: boolean;
}

/**
 * What the repository stores against what it holds, and what reclaim does next, or why it does
 * nothing: for measurements and operators (the gateway's reclaimState).
 */
export interface ReclaimState {
  /** The first RECLAIM_STATE_LIST listed packs, oldest first. */
  packs: ReclaimPack[];
  packs_total: number;
  bytes_total: number;
  /** The scanned packs' live bytes; null when nothing is scanned. */
  live_total: number | null;
  /** The last scan's end (ISO 8601), or null for never. */
  scanned_at: string | null;
  /** When reclaim's next step is due (ISO 8601), or null when nothing marks it. */
  due_at: string | null;
  /** The pack job running now (one at a time), or null. */
  job: Job["kind"] | null;
  /** The rewrite collected again on its next start (a root moved, or its start or report was lost). */
  collect: { pick: string; key: string } | null;
  /** The merge cap, over half of which a pack is frozen. */
  cap: number;
  /** Why the last reclaim step was refused, while no step has swapped since; else null. */
  error: string | null;
  why: string;
  /** The roots log's update guard, or null where the repository had no packs at the update. */
  guard: ReclaimGuard | null;
}

/**
 * The roots log's update guard on clean-up (guard-sql.ts): the first replacement since the update,
 * recorded a day before anything is replaced; rewrites held for a person; the replaced packs kept,
 * a week each; the last removal someone asked for; and whether clean-up is stopped (a pack put back).
 */
export interface ReclaimGuard {
  since: string;
  first: {
    pack: string;
    bytes: number;
    dropped: number;
    judged: number | null;
    changed: number;
    at: string;
    until: string;
    /** The rewrite that replaced it once the day was out (run again from the start): what it dropped. */
    replaced: { dropped: number; at: string } | null;
  } | null;
  held: { pack: string; why: string; at: string }[];
  kept_packs: number;
  kept_bytes: number;
  removal_at: string | null;
  stopped: { why: string; at: string } | null;
}

/**
 * An administrator's word to the update's guard (RepoDomain POST /packs/guard): let a held rewrite
 * go (one pack's, or every one), put a kept pack back, or restart clean-up after one was.
 */
export type ReclaimGuardAction =
  | { action: "release"; pack?: string }
  | { action: "put-back"; pack: string }
  | { action: "restart" };

// --- RepoDomain POST /packs/check and GET /packs/check/:id: the connectivity check (api) ---

/** A check asked for: its id, running; or, for a repository that stores nothing yet, nothing to check. */
export type CheckStarted =
  | { id: string; running: true }
  | { id: null; empty: true };

/**
 * A check's state: running until its report swaps, then the engine's answer (every object the roots
 * reach that no listed pack holds, the first CHECK_MISSING named with its root), or why it failed.
 */
export type CheckState =
  | { id: string; running: true }
  | { id: string; error: string }
  | ({ id: string } & CheckResult);
