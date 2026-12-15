// The pack aspect's contracts (program projects/platform/notebooks/design/repo-packs.md): what git
// sends repo to serve the git protocol, and what repo answers. git owns the protocol (pkt-lines, v0
// and v2 advertisement, negotiation, side-band, report-status); repo sees structured data and pack
// bytes (settled with plat-d1, 2026-12-14). Types only, until the bodies land; each call's request
// and answer are in test/fixtures/packs/, which git's tests replay.

import type {
  DurableObjectNamespace,
  Fetcher,
  ReadableStream,
} from "@cloudflare/workers-types";

/** What git holds to call repo: the RepoDomain namespace, RepoService, and git's own seal. */
export interface GitAccess {
  RepoDomain: DurableObjectNamespace;
  RepoService: Fetcher;
  /** git's service claim for the principal it serves (lib's claims v2, iss git). */
  token: string;
}

// --- RepoDomain POST /git/refs ---

export interface RefsRequest {
  /** The repository's storage key (D1-resolved by git), which names its RepoDomain. */
  repo: string;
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
  repo: string;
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
  | { pack: true };

// --- RepoDomain POST /git/receive ---

/** One ref update, as git parsed it from the command list. */
export interface Command {
  ref: string;
  old: string;
  new: string;
}

/**
 * The request's JSON head (framed: a 4-byte big-endian length, the head, then the raw pack bytes;
 * git refuses a head over 1 MB).
 */
export interface ReceiveHead {
  repo: string;
  commands: Command[];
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
  | { progress: string }
  | {
      report: {
        /** "ok", or why unpacking failed. */
        unpack: string;
        refs: ({ ref: string; ok: true } | { ref: string; error: string })[];
      };
    };

// --- The typed client (packs-client.ts implements it once lib lands; git calls it) ---

export interface PacksClient {
  /** RepoDomain POST /git/refs. */
  refs(access: GitAccess, req: RefsRequest): Promise<RefsResult>;
  /** RepoService POST /git/fetch: the head lines and the pack, as they come. */
  fetch(
    access: GitAccess,
    head: FetchHead,
    request: ReadableStream<Uint8Array>,
  ): Promise<ReadableStream<Uint8Array>>;
  /** RepoDomain POST /git/receive: NDJSON ReceiveLine, as it comes. */
  receive(
    access: GitAccess,
    head: ReceiveHead,
    pack: ReadableStream<Uint8Array> | null,
  ): Promise<ReadableStream<Uint8Array>>;
}
