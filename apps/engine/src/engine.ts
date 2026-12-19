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

import type { Packs, PacksPurpose } from "@githost/lib/claims";

/** What a grant is for: one call's kind of work (lib's PACKS_PURPOSES). */
export type Purpose = PacksPurpose;

/**
 * The seal's subject (lib's "packs" kind; issuer repo, audience engine). Lifetime: a job's ≤ 6 h,
 * any other ≤ 10 min, which the engine checks beyond the verifier's cap.
 */
export type PacksClaim = Packs;

/** The grant's lists, in the body beside the seal. */
export interface GrantScope {
  /**
   * Prefixes the call may read, each a bare storage key (`r7`, never `r7/`): the repository's own, the
   * prefix of every key in `keys` (a fork's borrowed packs live under its ancestors'), and a search
   * page's repositories. Deduplicated, in a fixed order, so the digest is stable.
   */
  read: string[];
  /** The repository's live packs, oldest first: what the engine serves from. */
  keys: string[];
  /**
   * Packs a rewrite replaced whose engine copies aren't confirmed gone: the engine retires each
   * and tombstones its key before serving the call, and echoes them in `forgotten`. One `keys`
   * lists too was put back (the update's guard): the engine lifts its tombstone instead.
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
/**
 * The engine's object limit isn't in it: EngineDomain knows the class it runs and adds that class's
 * limit to what it forwards (engine-size.ts `x-githost-max-objects`), and after a too-large it
 * keeps `needsObjects` and starts the next call a class up, as the gateway's Engine DO does.
 */
export interface ReceiveHead extends Granted, Sizing {
  /** Key to store the pushed pack under in R2: under the grant's `write` prefix. */
  key: string;
  commands: Command[];
  /** The default branch and its tip: what new branches compare against; null: unborn. */
  head: { ref: string; oid: string } | null;
  /** The repository's push-hook matchers, when it has a registration; null: none. */
  hooks: HookSpec | null;
  /** A path-limited writer's scopes (pathgrant.rs Spec: `{s: paths[][], n: paths[]}`), for one only. */
  pathGrant: { s: string[][]; n?: string[] } | null;
  /**
   * The pack is already in R2 at `key` (push-via-r2.md): the body holds only the commands, and the
   * engine reads the pack from there, writes only its index, and answers the same when asked again.
   * Absent: false, the pack follows in the body.
   */
  stored?: boolean | undefined;
  /**
   * Push protection for githost's own tokens (crates/engine leaked.rs): `allow`, the hashes of those the pusher
   * took a bypass for (at most 32), and `report`, the repository turned push protection off, so a token found is
   * answered and doesn't refuse the push. One let through either way is answered, to be revoked. Past 32 the
   * push is refused whatever this says. Absent: every token found refuses it.
   */
  tokens?: TokensRule | undefined;
}

/** A receive's rule for githost's own tokens (ReceiveHead's `tokens`). */
export interface TokensRule {
  allow: string[];
  report: boolean;
}

/** Push hooks' matchers (pushhooks.rs Spec): at most the registration's caps, checked at registration. */
export interface HookSpec {
  m: {
    /** Globs from the root (`*` within a segment, `**` across); empty: every path. */
    p: string[];
    /** Wants the old and new text of the paths it covers. */
    c: boolean;
  }[];
}

/** One pushed tip's kind, and a tag's peeled target. */
export interface TipInfo {
  oid: string;
  kind: string;
  peeled: string | null;
  workflows?: boolean | undefined;
  /** A commit tip's subject (first line, ≤ 200 characters): a refs/for pull request's title. */
  subject?: string | undefined;
}

/**
 * POST /receive-pack's answer: today's ReceiveRes (crates/engine/src/main.rs), and Forgotten; or a
 * push the engine's class can't hold (the engine's 400 with x-githost-needs-objects): EngineDomain has already kept `needsObjects`, so its
 * next start is a class up, and repo asks the client to push again (engine-size.ts).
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
  /**
   * Per commit of `commits`: the index in the push's `commands` of the update that carried it, -1
   * when none reaches it (carry.rs). Updates rank the default branch first, then branches by name,
   * then other refs by name; each walks parents within the pack only, so a commit goes to the first
   * that reaches it. Absent: not computed (no commits, or no command list).
   */
  carried_by?: number[] | undefined;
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
  /**
   * githost's own tokens the push held (leaked.rs): at most 32, never a token; `tokens_more`: there were more.
   * With `error` they refused it, by their form alone, and nothing was stored. Without, they were let through
   * (`tokens` in the head), and repo takes the push only once their revocation is queued.
   */
  tokens?: TokensFound[] | undefined;
  tokens_more?: boolean | undefined;
}

/** One githost token found in a push (crates/engine leaked.rs Found): its holder and hash, and where; never its text. */
export interface TokensFound {
  account: number;
  /** SHA-256 hex of the token's text, as auth keeps a credential's. */
  hash: string;
  object: string;
  commit?: string | undefined;
  path?: string | undefined;
  /** The line it's on in the file (or commit), 1-based: GitHub's `path:line`. */
  line?: number | undefined;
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
 * (the whole set is a code read: `compare`). `unknown`: couldn't tell; repo refuses. `excused`:
 * something outside them didn't count because `base`, the merge base with the default branch, has it
 * too: the first such path. Repo asks whether `base` was ever accepted.
 */
export interface PathsOutside {
  excused?: { base: string; path: string } | undefined;
  ref: string;
  outside?: string[] | undefined;
  count?: number | undefined;
  unknown?: boolean | undefined;
}

/** POST /upload-pack: framed; the head is this, the body the client's upload-pack request. */
/**
 * What a read by id is checked against (crates/engine/src/readable.rs): the ids a caller named that
 * repo couldn't vouch for itself, which the engine answers as never pushed unless the last scan's
 * reachable set (`reach`) or a pack listed since it (`fresh`) holds them. In a code call's params, and
 * a fetch's head.
 */
export interface Readable {
  reach: string | null;
  fresh: string[];
  ids: string[];
}

export interface UploadPackHead extends Granted {
  /** `<tag oid>:<peeled oid>` for include-tag. */
  tags: string[];
  /** deepen-not's resolved commits. */
  deepenNot: string[];
  protocol: 0 | 2;
  /** The wants repo couldn't vouch for, checked before any is served (main.rs upload_pack). */
  readable?: Readable;
  /**
   * The pack goes to R2 as a flight, which the caller follows (`x-githost-follow: 1`,
   * clone-via-r2.md); absent or false, it streams in the answer.
   */
  follow?: boolean | undefined;
  /**
   * The objects the listed packs hold: a reader's admission weighs the build by it
   * (engine-reader.ts). Absent, the build weighs its base alone.
   */
  objects?: number | undefined;
}

/**
 * POST /upload-pack's answer: the whole git response, or the protocol lines before the pack and
 * then the pack itself, streamed as the engine writes it (main.rs upload_pack). Nothing is stored:
 * the first byte leaves before the pack is finished.
 */
export type UploadPackResult =
  | { kind: "whole"; body: ReadableStream<Uint8Array> }
  | {
      kind: "stream";
      /** The git-encoded protocol lines before the pack. */
      lines: Uint8Array;
      /** The raw pack, still being written. */
      pack: ReadableStream<Uint8Array>;
      /** 0: no side-band; 1: side-band; 2: side-band-64k. */
      sideband: 0 | 1 | 2;
    }
  | {
      /**
       * The pack goes to R2 as the engine builds it, in parts, and the caller follows it there
       * (program clone-via-r2.md): the answer ends after the protocol lines, so a reset of the
       * Durable Object between cuts nothing a client is reading.
       */
      kind: "flight";
      /** The git-encoded protocol lines before the pack. */
      lines: Uint8Array;
      sideband: 0 | 1 | 2;
      flight: FlightPlan;
    };

/** A flight's parts as the engine plans them (`x-githost-flight`, `x-githost-flight-plan`). */
export interface FlightPlan {
  /** 64 lowercase hex characters: its parts are `flights/<repo>/<hash>/<n>` in the packs bucket. */
  hash: string;
  /** Part 0's size, small so the first pack bytes leave early. */
  part0: number;
  /** The planned size of each part after it. */
  size: number;
  /** The planned number of parts; a pack past its estimate may take more, up to PARTS_MAX (flight-bounds.ts). */
  count: number;
}

/**
 * One line of a flight's follow (`POST /flight/follow`, NDJSON), from the engine's own registry:
 * part `stored` is in R2; bytes written so far; the pack ended at `total` bytes over `parts`, with
 * its trailer (the pack's SHA-1, hex); all of a small pack, base64, when it ended within part 0
 * (then nothing is in R2); it failed, saying why; or `{}`, a keepalive every 5 s, so a cut
 * shows as silence.
 */
export type FlightEvent =
  | { stored: number }
  | {
      progress: {
        /** Objects the build has counted so far (eng-flight /3); most of a large clone's wait. */
        counted?: number | undefined;
        written: number;
      };
    }
  | { done: true; total: number; trailer: string; parts: number }
  | { inline: string; total: number; trailer: string }
  | { failed: true; reason: string }
  | Record<string, never>;

/**
 * Part n's size in a flight's plan: part 0 small; then `size` up to the planned count; past the
 * estimate, each part twice the one before, with no cap (a large part is a multipart upload,
 * flight-bounds.ts PIECE_BYTES): flight.rs part_len. The last part holds the rest.
 */
export function flightPartSize(plan: FlightPlan, n: number): number {
  if (n === 0) return plan.part0;
  if (n < plan.count) return plan.size;
  return plan.size * 2 ** Math.min(n - plan.count + 1, 16);
}

/** What a follow asks: the flight, and the first part not yet seen stored. */
export interface FollowRequest {
  hash: string;
  from: number;
  /**
   * A cover's follow (program cover-flight.md), opened as its clone is told to wait, perhaps before
   * its job reaches the engine: the engine holds it open, saying `{}`, until the flight is known, and
   * ends it with nothing said after a minute, to be opened again. Absent: unknown is a 404 at once.
   */
  wait?: true;
}

/**
 * POST /code/:action: a read the Container answers from the repository's packs. The actions and
 * their parameters are today's (crates/engine/src/code.rs and api.rs), copied as they are; the body is the grant and the action's own JSON object.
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
  | "markdown"
  | "readme"
  | "branches"
  | "record"
  | "workflows"
  | "merge"
  | "make"
  | "reach"
  | "merge3"
  | "tags"
  | "mergeability"
  | "overlap-paths"
  | "hunks"
  | "suggest"
  | "dirs"
  | "tree-delta"
  | "tree-commits"
  | "push-hooks"
  | "search"
  | "prefix";
/** A grant for code reads, with the packs it fills only on a miss (CodeRequest's `lazy`). */
export interface CodeGranted extends Granted {
  /**
   * Of the scope's `keys`, the hidden packs (repo's packsFor): filled only if the read names an
   * object the others lack (code.rs view_for). Empty when none may be left out.
   */
  readonly lazy: readonly string[];
}

export interface CodeRequest extends CodeGranted {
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
      /** Null only for an archive asked with `head: true`. */
      body: ReadableStream<Uint8Array> | null;
      /** The blob's id (blob), or the commit's (archive). */
      oid: string;
      /** The whole size in bytes, also when `head` asked for fewer; null when unknown. */
      size: number | null;
      /** The resolved ref's name (archive); null for a read by oid. */
      ref: string | null;
    };

// --- The code actions' answers, as the /code path gives them (RepoService → Repo DO → engine) ---
//
// The engine's own JSON (crates/engine/src/code.rs and api.rs), with what the Repo DO adds on the
// /code path: the resolved `ref` and `commit` where a ref was named, and each commit's `pushedBy`
// and `provenance` (commits, log, history, blame), so a code page is one /code call. A refusal
// the engine makes is `{error}`; one the Repo DO makes (an unknown ref, an empty repository) is
// `{message}`. Typed by their first callers (web, 2026-12-15); api's v3 shapes import them.

/** A commit's author or committer: `at` in ms since the epoch. */
export interface CodeSignature {
  name: string;
  email: string;
  at: number;
}

/** Who pushed a commit through githost, for whom, and the sessions behind it (the Repo DO's records). */
export interface CodeProvenance {
  pushed_by: {
    login: string;
    id: number | null;
    type: "Bot" | "User";
    kind: "agent" | "user" | "admin";
  } | null;
  /** Absent in a stranger's answer. */
  on_behalf_of?: { login: string; id: number | null } | null;
  /**
   * The pushing agent's creators, nearest first, ending at a person; [] for a person, a root agent
   * or a push with no chain recorded. Null where the Repo knows them by id only (`chain_ids`):
   * a front names them, or answers null, never a shorter list.
   */
  chain: { login: string; id: number; type: string }[] | null;
  /** The chain's account ids, as the push's seal named them ([] where there's none). */
  chain_ids: number[];
  /** `trailer`: claimed by the commit; `squash`: carried into a squash; `push`: the pusher's own. */
  sessions: {
    url: string;
    via: "trailer" | "squash" | "push" | "api" | "rebase";
  }[];
  origin?: string;
}

/** A commit as the engine reads it. `sessions`: its Agent-Session trailers, absent when none. */
export interface CodeEngineCommit {
  oid: string;
  tree: string;
  parents: string[];
  author: CodeSignature;
  committer: CodeSignature;
  message: string;
  sessions?: string[];
  /** In a log that leaves merges out: the left-out merge that landed this commit on the line. */
  landedIn?: string | undefined;
}

/** A commit on the /code path: the Repo DO drops `tree` and `sessions` and joins who pushed it. */
/** A commit in a list (log, history): with its tree, which REST's commit.tree names. */
export type CodeListedCommit = CodeCommit & {
  tree: string;
  /** With `landedIn`: the pull request that merged as that merge, if one did. */
  landedPull?: number | undefined;
};

export interface CodeCommit extends Omit<
  CodeEngineCommit,
  "tree" | "sessions"
> {
  /**
   * Who first pushed it, when, its ref log row, and the ref that carried it in (refs/heads/main),
   * or null where that isn't known.
   */
  pushedBy: {
    agent: string;
    at: number;
    seq: number;
    ref: string | null;
  } | null;
  provenance: CodeProvenance;
}

/**
 * One file of a diff (commit, compare, a pull request's files): at most 300, by path, built
 * through one diff budget (api.rs Budget). Its header and counts always; its patch only within the
 * budget, else `omitted` says why.
 */
export interface CodeDiffFile {
  path: string;
  /** Set for renamed and copied. */
  oldPath: string | null;
  status: "added" | "deleted" | "modified" | "renamed" | "copied";
  /** Null where the file wasn't read: a side past 4 MiB, or past the response's read budget. */
  additions: number | null;
  deletions: number | null;
  changes: number | null;
  /** Changed lines, as `changes`. */
  lines?: number | null | undefined;
  binary: boolean;
  /** Null when binary, too large to diff, or left out (`omitted`). */
  patch: string | null;
  /**
   * Why the patch is left out, null when it's inline: past the budget (about 50 files, 3,000
   * lines or 2 MiB), a side too large, binary, or a generated file. Asked for by `path`, it comes.
   * "whitespace": with `ignoreWhitespace`, its only change was whitespace, so there's nothing to show.
   */
  omitted?:
    | "budget"
    | "large"
    | "binary"
    | "generated"
    | "whitespace"
    | null
    | undefined;
  /** The new blob (the removed one, for deleted). */
  sha: string;
  /** With `hl`: per patch line, `[class, text]` tokens, or null for a line that isn't highlighted. */
  hl?: ([string, string][] | null)[];
}

/** 422 when a walk took too long: the engine's advice, which cap stopped it, and how far it got. */
export interface CodeTimeout {
  error: string;
  cap: "time" | "commits";
  commitsTraversed: number;
  ms: number;
}

/**
 * 422 from a carrying merge past the class's object limit (x-githost-max-objects): the engine's
 * advice, and how many objects the pull carries against the limit. Nothing was stored.
 */
export interface CodeCarryRefusal {
  error: string;
  cap: "objects";
  objects: number;
  limit: number;
}

/** What a path holds at a commit (code.rs contents). */
export type CodeContents =
  | {
      type: "dir";
      name: string;
      path: string;
      oid: string;
      entries: CodeTreeEntry[];
      truncated: boolean;
      total: number;
    }
  | {
      type: "file" | "symlink";
      name: string;
      path: string;
      oid: string;
      /** Six octal digits, "100644". */
      mode: string;
      size: number;
      /** Base64; absent past 1 MiB, except a symlink's. */
      content?: string;
      target?: string;
    }
  | { type: "submodule"; name: string; path: string; oid: string };

/** An annotated tag object as the engine reads it (tags.rs): null for an id that isn't a tag. */
export interface CodeTagObject {
  sha: string;
  tag: string;
  message: string;
  tagger: { name: string; email: string; at: number } | null;
  object: { sha: string; type: string };
  signature: string | null;
}

/** GitHub's git/trees body (code.rs git_tree). */
export interface CodeGitTree {
  sha: string;
  url: string;
  tree: {
    path: string;
    mode: string;
    type: "blob" | "tree" | "commit";
    sha: string;
    size?: number;
    url?: string;
  }[];
  truncated: boolean;
}

export interface CodeTreeEntry {
  name: string;
  path: string;
  /** Symlinks are blobs. */
  type: "tree" | "blob" | "commit";
  /** Six octal digits, "100644". */
  mode: string;
  oid: string;
  /** Null for a tree or a submodule. */
  size: number | null;
}

/** A page of branches or tags. */
export interface CodeBranches {
  /** The default branch's name (branches), or null (tags). */
  default: string | null;
  /** Every branch or tag, counted. */
  total: number;
  /** How many are ordered and paged, when that's fewer than there are (the Repo DO's cap). */
  listed?: number;
  page: number;
  perPage: number;
  branches: {
    name: string;
    oid: string;
    author: CodeSignature;
    committedAt: number;
    /** Against the base; null without one. Each stops at 1000. */
    ahead: number | null;
    behind: number | null;
    countsCapped: boolean;
    aheadCapped: boolean;
    behindCapped: boolean;
    /** Branch protection covers it (the Repo DO's rules); false for tags. */
    protected: boolean;
  }[];
}

/** A commit as the record pass names it (crates/engine/src/record.rs): time in ms, its git author. */
export interface CodeRecordCommit {
  sha: string;
  subject: string;
  at: number;
  author: { name: string; email: string };
  merge?: boolean;
}

/** A status document as the record pass reads it: at most 16 KiB per project. */
export interface CodeRecordDoc {
  path: string;
  branch: string;
  markdown: string | null;
  html?: string;
  truncated: boolean;
  too_large?: number;
  last: CodeRecordCommit | null;
}

/** A project: a directory holding a status or plan file ("" is the root). */
export interface CodeRecordProject {
  path: string;
  name: string;
  /** Its status file's first line, when that's a level-one heading. */
  heading: string | null;
  parent: string | null;
  status_path: string | null;
  status_line: string | null;
  plan: { path: string; heading: string } | null;
  last: CodeRecordCommit | null;
  authors: { name: string; email: string }[];
  branch: {
    name: string;
    sha: string;
    ahead: number;
    behind: number;
    capped: boolean;
    ahead_capped: boolean;
    behind_capped: boolean;
    last: CodeRecordCommit;
    status_line: string | null;
  } | null;
  activity: (CodeRecordCommit & { branch: string; project: string })[];
  status: CodeRecordDoc | null;
}

/** Front matter as the index reads it: top-level strings and lists. */
export type CodeRecordFront = Record<string, string | string[]>;

/** One index file (record/issues.rs `file`): gone, or an issue, comment, readme or schema. */
export type CodeRecordFile =
  | {
      path: string;
      project: string;
      kind: "issue" | "comment" | "issue_readme" | "issue_schema";
      deleted: true;
    }
  | {
      path: string;
      project: string;
      kind: "issue" | "comment";
      /** A comment's issue file. */
      issue?: string;
      title: string;
      front: CodeRecordFront;
      changed_keys?: string[];
      branch?: string;
      /** Its blob id (record/issues.rs `file`): what a write's `base` names. */
      oid: string;
      body: string;
      body_truncated: boolean;
      added_by?: CodeRecordCommit | null;
      changed_by?: CodeRecordCommit | null;
      diverged?: boolean;
    }
  | {
      /** A folder's README or schema file: the engine sends no blob id for these. */
      path: string;
      project: string;
      kind: "issue_readme" | "issue_schema";
      title: string;
      front: CodeRecordFront;
      changed_keys?: string[];
      branch?: string;
      body: string;
      body_truncated: boolean;
      added_by?: CodeRecordCommit | null;
      changed_by?: CodeRecordCommit | null;
      diverged?: boolean;
    };

/** One commit in an issue file's history (record/issues.rs `history`). */
export interface CodeRecordHistoryEntry {
  subject: string;
  sha: string;
  at: number;
  author: { name: string; email: string };
  changed: Record<
    string,
    { old: string | string[] | null; new: string | string[] | null }
  >;
  body: boolean;
  comments: string[];
  created: boolean;
}

/** The index's part: a diff from the index's tip, or a page of a rebuild. */
export type CodeRecordIssues = {
  sig: string;
  built_from: string;
  sources: Record<string, string>;
  at: number;
  files: CodeRecordFile[];
  /** The ask's `seek`, found in all of history: each file's adding commit and its version's, or null. */
  found?: Record<
    string,
    { added_by: CodeRecordCommit | null; changed_by: CodeRecordCommit | null }
  >;
} & (
  | {
      mode: "diff";
      history?: { entries: CodeRecordHistoryEntry[]; cut: string[] };
    }
  | { mode: "page"; next: string | null; truncated: boolean }
);

/** Where the pass found the projects, sent back with the next pass (opaque to the Repo). */
export interface CodeRecordPlaces {
  from: string;
  sig: string;
  projects: string[];
  truncated: boolean;
}

/** The record pass's answer: nothing to read (no branches), or the summary and the index's part. */
export type CodeRecordAnswer =
  | { githost?: undefined; built_from: null; ref: string | null }
  | {
      githost: true;
      config: {
        tree: string | null;
        parsed:
          | { keys: Record<string, unknown>; warnings: string[] }
          | { error: string };
      };
      places: CodeRecordPlaces;
      built_from: string;
      ref: string | null;
      status: CodeRecordDoc | null;
      plan: { path: string; heading: string } | null;
      projects: CodeRecordProject[];
      projects_truncated: boolean;
      notes: {
        path: string;
        project: string | null;
        heading: string;
        last: CodeRecordCommit;
      }[];
      branches: {
        name: string;
        sha: string;
        ahead: number;
        behind: number;
        capped: boolean;
        ahead_capped: boolean;
        behind_capped: boolean;
        last: CodeRecordCommit;
      }[];
      branches_total: number;
      activity: (CodeRecordCommit & { branch: string; project: string })[];
      issues: CodeRecordIssues | null;
    }
  | {
      githost: true;
      places: CodeRecordPlaces;
      built_from: string;
      issues: CodeRecordIssues | null;
    };

/** The index's ask: a rebuild, its next page, or a diff from the index's tip. */
export type CodeRecordIssuesAsk =
  | Record<string, never>
  | { cursor: string }
  | {
      from: string;
      sig: string;
      sources: Record<string, string>;
      /**
       * Files the record has no adding commit for (a rebuild's bounded walk missed them), at most
       * 50: sought in all of history, with the blob when its version's commit is missing too.
       */
      seek?: { path: string; oid?: string }[];
    };

/** Each JSON action's parameters (as a surface sends them: refs by name) and its answer. */
export interface CodeActions {
  /**
   * The commits whose ids start with each of `prefixes` (code.rs commits_by_prefix): 7 to 39 hex
   * digits, at most 10. Each answers at most 10 commits, sorted: one is the commit, more are
   * ambiguous, none is no such commit (or none the caller may read by its id).
   */
  prefix: {
    params: { prefixes: string[] };
    answer: { commits: Record<string, string[]> };
  };
  /**
   * Files' text at a commit (code.rs blobs): each path's blob id (null: no file there) and its text
   * (null past the engine's per-file or total cap). At most MAX_BLOBS paths.
   */
  blobs: {
    params: { commit: string; paths: string[] };
    answer: {
      files: { path: string; oid: string | null; text?: string | null }[];
    };
  };
  /**
   * The record pass (record.rs): projects, status, activity and the issue index's part, for these
   * tips (at most 10,000 branches) with `head` the default branch. `summary: false` asks for the
   * index alone (a rebuild's later pages).
   */
  record: {
    params: {
      head: string | null;
      tips: [string, string][];
      issues: CodeRecordIssuesAsk;
      places: CodeRecordPlaces | null;
      links: { blob: string; tree: string; raw: string } | null;
      summary?: boolean;
    };
    answer: CodeRecordAnswer;
  };
  /**
   * What is at a path (code.rs contents): a directory's entries (at most `limit`, `truncated` past
   * them, `total` all of them), a file or symlink with its content as base64 (absent past 1 MiB;
   * a symlink's target), or a submodule. 404 "path not found".
   */
  contents: {
    params: { ref?: string; path?: string; limit?: number };
    answer: CodeContents & { ref: string; commit: string };
  };
  /**
   * A tree by its id, or a commit's or tag's (a ref names one too), as GitHub's git/trees body
   * (code.rs object): its entries' URLs under `api`, at most 100,000 entries and 7,000,000 bytes of
   * them, `truncated` past either. 404 "tree not found".
   */
  gitTree: {
    params: { sha: string; recursive?: boolean; api: string };
    answer: CodeGitTree;
  };
  /**
   * An annotated tag object by its id (tags.rs, the engine's `tags` action for one oid): 404 for
   * anything but 40 hex or an object that isn't a tag.
   */
  gitTag: {
    params: { sha: string };
    answer: CodeTagObject;
  };
  /** 404 "directory not found". */
  tree: {
    params: {
      ref?: string;
      path?: string;
      recursive?: boolean;
      limit?: number;
    };
    answer: {
      ref: string;
      commit: string;
      path: string;
      entries: CodeTreeEntry[];
      truncated: boolean;
      /** Null only when recursive and truncated. */
      total: number | null;
    };
  };
  /**
   * Each entry's last commit in a folder: one bounded walk (code.rs tree_commits), at most 1,000
   * names (`names` picks them; absent, the folder's first 1,000). Past the walk's bound `complete`
   * is false, the names it didn't reach are absent from `entries`, and each of them last changed at
   * or before `before` (ms), the newest commit left unread. A folder past 1,000 names is also
   * `complete` false, with `before` null when the walk finished: those names weren't asked about.
   * 404 "directory not found".
   */
  treeCommits: {
    params: { ref?: string; path?: string; names?: string[] };
    answer: {
      ref: string;
      commit: string;
      /** Entry name → the oid of the commit that last changed it. */
      entries: Record<string, string>;
      commits: Record<string, CodeCommit>;
      complete: boolean;
      /** How many commits the walk read: past its bound, the rows it didn't reach are older. */
      scanned: number;
      before: number | null;
    };
  };
  /** Newest first; resumes after `after` (an oid). 422 CodeTimeout. */
  log: {
    /** `noMerges`: merge commits are walked through, not listed. */
    params: {
      ref?: string;
      limit?: number;
      after?: string;
      noMerges?: boolean;
    };
    answer: CodeListedCommit[];
  };
  /** History of a path, a page at a time: `next` is an opaque cursor. */
  history: {
    params: { ref?: string; path: string; limit?: number; cursor?: string };
    answer: {
      commits: CodeListedCommit[];
      next: string | null;
      scanned: number;
      skipped?: number;
    };
  };
  /** A commit against its first parent. 404 "commit not found". */
  commit: {
    params: {
      oid: string;
      hl?: boolean;
      /**
       * Lines that differ only in whitespace aren't changes (GitHub's `?w=1`); the lines shown are
       * still the real ones. A file whose only change was whitespace is listed with `omitted:
       * "whitespace"`.
       */
      ignoreWhitespace?: boolean;
    };
    answer: CodeCommit & {
      /** Kept on a single commit (REST's commit.tree), though lists of commits drop it. */
      tree: string;
      /** `partial`: some file wasn't read, so the sums don't cover the change. */
      stats: {
        additions: number;
        deletions: number;
        total: number;
        partial?: boolean | undefined;
      };
      files: CodeDiffFile[];
      filesTruncated: boolean;
      totalFiles: number;
      /** The change list stopped at 3,000: `totalFiles` is at least this many. */
      totalFilesCapped?: boolean | undefined;
    };
  };
  /**
   * Changed files a page at a time (crates/engine api.rs `diff`): from merge-base(base, head) with
   * `base` (a pull request's Files changed), else from head's first parent (a commit's). `perPage`
   * at most 100 (0: no files, with `stats` only the sums); `stats` adds the sums over every file;
   * `hl` each file's highlighting tokens, as compare's. 422 past the merge base's caps.
   */
  diff: {
    params: {
      /** Absent with the body's `pull` (and no base): Repo reads the pull's own sides. */
      head?: string;
      base?: string;
      page?: number;
      perPage?: number;
      stats?: boolean;
      hl?: boolean;
      /**
       * Lines that differ only in whitespace aren't changes (GitHub's `?w=1`); the lines shown are
       * still the real ones. A file whose only change was whitespace is listed with `omitted:
       * "whitespace"`.
       */
      ignoreWhitespace?: boolean;
    };
    answer: {
      mergeBase: string | null;
      files: CodeDiffFile[];
      totalFiles: number;
      additions?: number;
      deletions?: number;
      /** With `stats`: some file wasn't read, or the list stopped, so the sums don't cover the change. */
      statsPartial?: boolean | undefined;
      /**
       * The change list stopped at 3,000 (the engine's), or repo's, for a pull's files (the body's
       * `pull`, no base or head): past 3000, empty pages.
       */
      truncated?: boolean;
    };
  };
  /** Commits oldest first, a page at a time; files on page 1 only. 422 CodeTimeout. */
  compare: {
    params: {
      /** Both absent with the body's `pull`: Repo reads the pull's own sides. */
      base?: string;
      head?: string;
      page?: number;
      perPage?: number;
      files?: boolean;
      hl?: boolean;
      /** One changed file alone, under a one-file budget (a page's "Load diff"). */
      path?: string | undefined;
      /**
       * Lines that differ only in whitespace aren't changes (GitHub's `?w=1`); the lines shown are
       * still the real ones. A file whose only change was whitespace is listed with `omitted:
       * "whitespace"`.
       */
      ignoreWhitespace?: boolean;
    };
    answer: {
      base: string;
      head: string;
      baseRef: string;
      headRef: string;
      mergeBase: string | null;
      status: "identical" | "ahead" | "behind" | "diverged";
      aheadBy: number;
      behindBy: number;
      countsCapped: boolean;
      totalCommits: number;
      page: number;
      perPage: number;
      commits: CodeListedCommit[];
      files: CodeDiffFile[] | null;
      filesTruncated: boolean;
      totalFiles: number | null;
      /** With files: the change list stopped at 3,000, so `totalFiles` is at least this many. */
      totalFilesCapped?: boolean | undefined;
      /** With files: the listed files' sums; `partial` when some file wasn't read. */
      stats?:
        | { additions: number; deletions: number; partial: boolean }
        | undefined;
      /** Repo's, for a pull's commits (the body's `pull`, no base or head): past 250, empty pages. */
      truncated?: boolean;
    };
  };
  /** 404 "file not found"; 400 for bad ranges; 422 CodeTimeout. */
  blame: {
    params: { ref?: string; path: string; ranges?: [number, number][] | null };
    answer: {
      ref: string;
      commit: string;
      path: string;
      lines: number;
      ranges: {
        start: number;
        lines: number;
        commit: string;
        origStart: number;
        origPath: string;
      }[];
      /** Past the Repo DO's join cap the rest have no provenance, and `provenance_truncated` is set. */
      commits: Record<
        string,
        Omit<CodeCommit, "pushedBy" | "provenance"> & {
          provenance?: CodeProvenance;
        }
      >;
      provenance_truncated?: true;
      stats: { commitsTraversed: number; blobsDiffed: number; ms: number };
      cached: boolean;
    };
  };
  /** Language and lines are null when the file isn't highlighted. 404 "file not found". */
  highlight: {
    params: { ref?: string; path: string };
    answer: {
      ref: string;
      commit: string;
      oid: string;
      language: string | null;
      /** HTML per line: spans of class `t-<kind>`. */
      lines: string[] | null;
    };
  };
  /** 404 "directory not found" or "README not found"; 422 "not a Markdown file". */
  readme: {
    params: {
      ref?: string;
      path?: string;
      file?: boolean;
      /** URL templates with `{path}` for the README's relative links. */
      links?: { blob?: string; tree?: string; raw?: string };
    };
    answer: {
      ref: string;
      commit: string;
      path: string;
      name: string;
      oid: string;
      size: number;
      markup: "markdown" | "text";
      html: string;
      /** The source is over 512 KiB. */
      truncated: boolean;
    };
  };
  /**
   * Markdown bodies to sanitized HTML, a page's in one call (crates/engine/src/markdown.rs
   * render_with; code.rs markdown_docs): issue and pull request bodies, comments, reviews, release
   * notes. Each doc is rendered as a README is (CommonMark and GitHub's extensions), with the
   * conversation's references linked: `#n` from `refs.issues`, `@login` from `refs.accounts`, and
   * commit id prefixes from `shas`, which the engine resolves against the repository's packs.
   * The front composes it (@githost/rest): Repo linkFacts gives the issue numbers, the directory
   * batch the accounts, then this one call. The Repo DO adds `refs.full` (the repository's
   * `owner/name`, which references link under) and the grant; a doc names nothing else.
   * Bounds: at most 512 docs (the rest are not answered, so `html` is shorter), each cut at
   * 128 KiB; at most 100 `shas`. An empty doc answers "".
   */
  markdown: {
    params: {
      docs: string[];
      /** Commit id prefixes (7 to 40 hex digits) the caller found in the docs. */
      shas?: string[];
      refs?: {
        /** Issue numbers there that exist: true for a pull request. */
        issues: Record<string, boolean>;
        /** Logins that exist, lowercased: their account type (`User`, `Bot`, `Organization`). */
        accounts: Record<string, string>;
      };
    };
    answer: {
      /** One per doc, in order, up to 512. */
      html: string[];
      /** Each prefix asked → its full commit id, or null when it names no commit there. */
      commits?: Record<string, string | null>;
    };
  };
  /**
   * A page of branches: the default first, then newest commit, then name. The Repo DO picks the
   * page's tips and the base (the default branch, or `base`); `q` keeps the branches whose name
   * contains it, ignoring case.
   */
  branches: {
    params: { base?: string; page?: number; perPage?: number; q?: string };
    answer: CodeBranches;
  };
  /** A page of tags, newest commit first: the branches answer over refs/tags (peeled), no base. */
  tags: {
    params: { page?: number; perPage?: number };
    answer: CodeBranches;
  };
  /**
   * A page of code search over HEAD's branch, from the repository's index (search.rs): the Repo DO
   * reads its manifest and EngineDomain searches its segments. `q` is the engine's query (words,
   * "phrases", /regex/, path:, language:, extension:, NOT, OR); one the engine can't read is a 422.
   * Only the first 1,000 results are served. The index may lag the branch: `indexed` is the commit it
   * reads (null before the first build, when nothing matches), and `behind` says a build was wanted,
   * which `incomplete_results` reports too.
   */
  search: {
    params: { q: string; page?: number; per_page?: number };
    answer: SearchCodeResult & { indexed: string | null; behind: boolean };
  };
  /**
   * What the code index holds (GET /api/v3/search/index/:owner/:repo): the default-branch commit its
   * segments index (null before the first build), when that last moved, its segments' sums, and the
   * engine's build stats. Read from the Repo's own manifest, with no engine call.
   */
  searchIndex: {
    params: Record<string, never>;
    answer: {
      indexed: string | null;
      updatedAt: number | null;
      segments: number;
      documents: number;
      bytes: number;
      stats: unknown;
    };
  };
  /**
   * Commit search over HEAD's branch's history as the Repo indexes it (search/commits-ops.ts):
   * words in messages and GitHub's commit qualifiers (author-name:, author-email:, committer-name:,
   * committer-email:, author:, committer:, author-date:, committer-date:, merge:, hash:, parent:,
   * tree:), best match first, or by a date. Answered from the Repo's own index, with no engine call.
   * `indexed` is the tip whose history is wholly indexed; while a walk is still reading, or the
   * branch has moved past it, `incomplete_results`. Only the first 1,000 results are served.
   */
  searchCommits: {
    params: {
      q: string;
      sort?: "author-date" | "committer-date";
      order?: "asc" | "desc";
      page?: number;
      per_page?: number;
    };
    answer: {
      total_count: number;
      incomplete_results: boolean;
      items: SearchCommitItem[];
      indexed: string | null;
    };
  };
  /**
   * A dry run of each merge method of `theirs` into `ours` (oids), writing nothing; with `owners`
   * the code owners of the change (CODEOWNERS at `ours`), with `paths: N` the change's paths, with
   * `size` its sums. 422 when the merge base is too far (compare's answer). With `carry` (a
   * fork's pull, as the merge would carry it), 422 CodeCarryRefusal past the class's object
   * limit, as the merge would answer. The merge aspect's merge/compute calls it (api.rs
   * mergeability).
   */
  mergeability: {
    params: {
      ours: string;
      theirs: string;
      carry?: boolean | undefined;
      methods?: ("merge" | "squash" | "rebase")[];
      owners?: boolean;
      paths?: number;
      size?: boolean;
    };
    answer: {
      merge?: CodeMergeMethodState;
      squash?: CodeMergeMethodState;
      rebase?: CodeMergeMethodState;
      owners?: CodeOwners;
      /**
       * `unrelated`: `theirs` shares no commit with `ours`, so `paths` are every file of it, which
       * says nothing of what it changes.
       */
      paths?: {
        paths: string[];
        truncated: boolean;
        unrelated?: true | undefined;
      };
      /** `partial` only when the sums don't cover the whole change (past the list or the read budget). */
      size?: {
        /** The commits of `theirs` that `ours` lacks; absent when the count stopped at a cap. */
        commits?: number | undefined;
        files: number;
        additions: number;
        deletions: number;
        partial?: true | undefined;
        /** The commit both share; absent when they share none. */
        base?: string | undefined;
      };
    };
  };
  /**
   * The overlaps rows' measure (crates/engine/src/overlap.rs held_pairs; githost#95): for each of
   * ≤ 25 pairs, the paths `theirs` changed since its merge base with `ours` that `ours` doesn't
   * already have the same way, ≤ `paths` of them. Null: the call's time ran out first (ask again);
   * `error`: the merge base is past compare's caps, or an object is missing.
   */
  "overlap-paths": {
    params: {
      pairs: { ours: string; theirs: string }[];
      paths?: number;
    };
    answer: {
      answers: (
        | {
            paths: string[];
            truncated: boolean;
            /** The two share no commit: nothing is held. */
            unrelated?: true | undefined;
          }
        | { error: string }
        | null
      )[];
    };
  };
  /**
   * GitHub's diff_hunk and position for each comment on the diff base..head, or from their merge
   * base with `mergeBase` (a pull's diff): null for a line that isn't in it. At most 300 comments
   * (api.rs hunks). 422 when the merge base is too far.
   */
  hunks: {
    params: {
      base?: string | null;
      head: string;
      mergeBase?: boolean;
      comments: { path: string; line: number; side?: "LEFT" | "RIGHT" }[];
    };
    answer: ({ diffHunk: string; position: number } | null)[];
  };
  /**
   * The entries of each directory in `dirs` ("" is the root) at `commit`, as git's tree rows
   * [name, mode, oid]; null for one that doesn't exist there. Repo's server-side commits read the
   * directories on their edited paths with it (apps/repo/src/commits/commits-ops.ts). 404 when
   * `commit` isn't a commit here.
   */
  /**
   * The wiki's merge on save (merge3.rs): one page's three-way text merge by lines, as `git
   * merge-file` merges, of the blobs `base` (the page the editor read; null for none, a page both
   * sides added) and `theirs` (the page now) with `ours` (the save's bytes, base64). Merged, the
   * text (base64); else each passage both sides changed differently: its first line in theirs
   * (1-based) and its text in each, with the draft (no conflict markers) and where each sits in
   * it. 413 when any of the three is over 1 MiB, 404 for an id that isn't a blob here, 400 for
   * bad params. The blobs' text comes back, and the engine reads any id it's given: an id from
   * the client (the editor's `base`) must be listed in the call's `readable.ids`, or resolved by
   * the caller from the page's own history, never passed through.
   */
  merge3: {
    params: { base: string | null; theirs: string; ours: string };
    answer:
      | { merged: string }
      | {
          /** The merge as far as it goes: theirs' changes that don't overlap, ours elsewhere (base64). */
          draft: string;
          passages: {
            line: number;
            /** Its first line in the draft (1-based), and how many lines it has there (ours'). */
            draftLine: number;
            draftLines: number;
            base: string;
            theirs: string;
            ours: string;
          }[];
        };
  };
  dirs: {
    params: { commit: string; dirs: string[] };
    answer: {
      dirs: Record<string, [name: string, mode: number, oid: string][] | null>;
    };
  };
  /**
   * Merge `theirs` into `ours` by `method`, writing the result's pack to R2 under `key` (a push
   * grant's write prefix). MergePath calls it, then moves the ref in one transaction. With
   * `carry`, the pack also holds every object reachable from `theirs` and not from `ours` (a fork's
   * pull, whose objects the base doesn't hold), a fast-forward's included; past the class's object
   * limit that's a 422 CodeCarryRefusal before anything is written, which a dry run (writing
   * nothing) answers too, so a page that asks first never offers a merge that refuses.
   */
  merge: {
    params: {
      key: string;
      ours: string;
      theirs: string;
      method?: "merge" | "squash" | "rebase";
      fastForward?: boolean;
      dryRun: boolean;
      carry?: boolean | undefined;
      message: string;
      name: string;
      email: string;
      author?: { name: string; email: string };
      now?: number;
      /**
       * Squash only: the pull's stored sessions (push option, API), ≤20. The squash commit's
       * message gains an `Agent-Session:` trailer for each, beside its commits' trailer sessions.
       */
      sessions?: readonly string[] | undefined;
      /**
       * Push hooks (api.rs merge_hooks): the answer's `hooks` is push-hooks' for `ref` moving to
       * the merge's tip, from the objects it just wrote. `spec`: the matchers, percent-encoded
       * JSON; `head`: the default branch and its tip. Never on a dry run.
       */
      hooks?: { ref: string; spec?: string; head?: string[] } | undefined;
    };
    answer: {
      method: "up-to-date" | "fast-forward" | "merge" | "squash" | "rebase";
      oid: string;
      /** The first 100 conflicting paths, sorted; `conflictsTotal` counts them all. */
      conflicts: string[];
      conflictsTotal: number;
      conflictCommit?: string;
      commits?: number;
      pack?: {
        key: string;
        objects: number;
        bytes: number;
      };
      /**
       * Rebase: each commit it wrote, as [original, new], in order (a commit dropped as already
       * applied has no pair). Empty otherwise: a merge or squash writes the one commit, `oid`.
       */
      rewritten: readonly (readonly [string, string])[];
      /** Push hooks' inputs for the merge, when `hooks` asked; `error`: the engine couldn't read them. */
      hooks?: (HookChanges & { error?: string | undefined }) | undefined;
    };
  };
  /**
   * One git object made from its parts (make.rs), with the subtrees and inline blobs a tree needs,
   * stored as one pack under `key` (a push grant's write prefix). What it names must be stored and of
   * the right kind, and a commit in `strangers` must also be one `tips` reach: else 422 in GitHub's
   * words.
   */
  make: {
    params: {
      key: string;
      /** The API's base for the repository, which a tree's entry URLs start with. */
      api: string;
      object: MakeObject;
      tips: readonly string[];
      strangers: readonly string[];
      /**
       * Listed packs a reader mayn't be given (Repo's holdsUnreadable): an id only they hold is
       * answered as one not stored, and what's sent that only they hold is stored again.
       */
      unreadable: readonly string[];
      /**
       * In a fork, packs borrowed from a repository its writer can't read: fenced out as `unreadable`
       * is, but for what the fork's last scan reached (`reach`, its key; null before the first scan).
       */
      lent?: readonly string[] | undefined;
      reach?: string | null | undefined;
    };
    answer: {
      oid: string;
      kind: MakeObject["kind"];
      /** Null: every object was stored already, and nothing was written. */
      pack: {
        key: string;
        objects: number;
        bytes: number;
      } | null;
      /** The ids it names directly: holding it holds them. */
      names: string[];
      /** The object as its own read answers it (`commit`, `gitTag`, `object`); null for a blob. */
      value: unknown;
    };
  };
  /**
   * Whether a ref may be pointed at `oid` (make.rs reach). `kind` null: not stored. `known`: a commit
   * one of `tips` reaches. `forward`: moving from `old` only adds commits; null when `old` isn't
   * given or either isn't a commit. 422 past compare's caps.
   */
  reach: {
    params: { oid: string; tips: readonly string[]; old?: string | undefined };
    answer: {
      kind: MakeObject["kind"] | null;
      known: boolean;
      forward: boolean | null;
    };
  };
}

/** Who made a commit or a tag, and when: seconds since the epoch, the zone's offset in seconds. */
export interface MakeWho {
  readonly name: string;
  readonly email: string;
  readonly time: number;
  readonly offset: number;
}

/** A git object as `make` takes it. */
export type MakeObject =
  | {
      readonly kind: "blob";
      readonly content: string;
      readonly encoding: "utf-8" | "base64";
    }
  | {
      readonly kind: "tree";
      /** A tree, or a commit for its tree, that `entries` are laid over; null: an empty one. */
      readonly base: string | null;
      /** An entry with neither `sha` nor `content` takes its path out. */
      readonly entries: readonly {
        readonly path: string;
        readonly mode?: string | undefined;
        readonly sha?: string | undefined;
        readonly content?: string | undefined;
      }[];
    }
  | {
      readonly kind: "commit";
      readonly tree: string;
      readonly parents: readonly string[];
      readonly author: MakeWho;
      readonly committer: MakeWho;
      readonly message: string;
      readonly signature?: string | undefined;
    }
  | {
      readonly kind: "tag";
      readonly tag: string;
      readonly object: string;
      readonly target: "commit" | "tree" | "blob" | "tag";
      readonly tagger: MakeWho;
      readonly message: string;
    };

/** How one merge method would go (api.rs mergeability). */
export interface CodeMergeMethodState {
  /** "unavailable": rebase only, past the engine's rebase limit. */
  state: "up-to-date" | "fast-forward" | "clean" | "conflict" | "unavailable";
  /** The first 100 conflicting paths, sorted (merge.rs MAX_CONFLICT_PATHS). */
  conflicts: string[];
  /** How many paths conflict: past 100, more than `conflicts` names. */
  conflictsTotal: number;
  conflictCommit?: string;
  reason?: string;
}

/** A change's code owners (owners.rs): owners as CODEOWNERS names them, `login` or `org/team`. */
export interface CodeOwners {
  /** The CODEOWNERS file used, or null when the base has none. */
  file: string | null;
  sets: {
    pattern: string;
    owners: string[];
    paths?: number;
    sample?: string[];
  }[];
  unowned?: number;
  unowned_sample?: string[];
  /** Changed paths looked at. */
  paths: number;
  /** More than 50 sets: the rest aren't listed. */
  truncated: boolean;
  /** Why the file was found but not read (over 3 MB). */
  error?: string;
}

/**
 * The streamed actions' parameters: `blob` (`head` reads at most that many bytes) and `archive`
 * (`head: true` answers its size and no body, building it if it isn't cached).
 */
export interface CodeStreams {
  /**
   * A file at a ref by its path (at most `head` bytes), or a blob by its id (git/blobs: base64
   * text with `encoding`). Past 100 MB, 413 either way.
   */
  blob:
    | { ref?: string; path: string; head?: number }
    | { oid: string; encoding?: "base64" };
  archive: { ref?: string; format: "zip" | "tar.gz"; head?: boolean };
  /**
   * A pull request as text (with the body's `pull`): its diff or its commits as patches, at most
   * 300 files and 3 MiB, else 406 `{error: "too_large", files, maxFiles, maxBytes}`.
   */
  rawdiff: { format: "diff" | "patch" };
}

/**
 * What a clone may be given, of a reclaim job's roots and packs (program design/clone-carries.md,
 * step 2). Absent: every root is visible and no pack hidden, as before it.
 */
/**
 * A job's roots as a change from the roots object at its `rootsKey` (repo's reclaim-ops.ts
 * syncRoots): the object lists `base` visible roots first, then the rest; the job's roots are the
 * object's less `removed`, with `visible` added after the visible part and `kept` after the rest.
 * EngineDomain applies it as it streams the object into the engine's body, so the engine sees one
 * list, visible first, as without it. Repo stores a new object once the change outgrows
 * MAX_ROOTS_DELTA, so a job never carries more ids than that.
 */
export interface RootsDelta {
  base: number;
  visible: string[];
  kept: string[];
  removed: string[];
}

/** The most ids a job's RootsDelta carries, its three lists together. */
export const MAX_ROOTS_DELTA = 8192;

/**
 * A reclaim job's roots: the roots object at `key`, with `delta` applied when there is one, `count`
 * roots in all. Sent as `roots`, never `rootsKey`: an EngineDomain from before it requires
 * `rootsKey`, so it refuses the job rather than walk the object alone and miss the delta (a deploy
 * or a rollback that leaves the two Workers at different versions). An older Repo sends `rootsKey`,
 * the whole list, which EngineDomain still takes, as `{key}` with no count.
 */
export interface JobRoots {
  key: string;
  count?: number;
  delta?: RootsDelta;
}

/**
 * What EngineDomain gave the engine for a job's roots (PackJobReport's `roots`): the object it read,
 * how many roots it sent (checked as they streamed: a list of another length fails the job), and
 * rootsDigest of the roots it was asked for. Repo replaces nothing unless all three are what it
 * sent: the decision sits in the code that deletes, not in how another version behaves.
 */
export interface RootsRead {
  key: string;
  count: number | null;
  digest: string;
}

/**
 * The SHA-256 of a job's roots as asked for: the object's key, the count, and the delta's lists in
 * the order sent. A count alone can match by accident (one root added and one left out).
 */
export async function rootsDigest(roots: JobRoots): Promise<string> {
  const d = roots.delta;
  const text = JSON.stringify([
    roots.key,
    roots.count ?? null,
    d?.base ?? null,
    d?.visible ?? [],
    d?.kept ?? [],
    d?.removed ?? [],
  ]);
  const sum = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return [...new Uint8Array(sum)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export interface Split {
  /**
   * How many of the roots, from the first, a clone or fetch may reach (refs, pull request heads);
   * the rest only keep what they reach (kept tips, drafts, decisions, the queue).
   */
  visible?: number;
  /** Listed packs no clone or fetch is given. */
  hidden?: string[];
}

/** A Container job: repo's pack maintenance, reported by queue (PackJobReport). */
export type Job =
  /** Merge `merge` (of the live `keys`) into one pack stored under `key`. */
  | { kind: "repack"; merge: string[]; key: string }
  /**
   * Reachability from the job's `roots` (JobRoots): each live pack's live, unreachable and
   * duplicated bytes. A job's roots are an object of their own, `<repo>/<id>.roots` (packstore.ts
   * validRootsKey), each a 40-hex object id and a newline, which repo stores through EngineService
   * /packs/put under the job's grant before it starts the job (at most MAX_PUT bytes: 2.5 million
   * roots). EngineDomain streams it into the engine's body, so no Worker or Durable Object holds the
   * list, however many roots a repository has.
   */
  | ({
      kind: "scan";
      roots: JobRoots;
      /**
       * Key for the reachable set the engine stores (`<repo>/<id>.reach`, packstore.ts
       * validReachKey): what a read by id may be given (readable.rs). Absent: not stored.
       */
      reach?: string;
    } & Split)
  /**
   * Copy `pack`'s live entries into a new pack under `key`; what roots that moved since the
   * engine's record of this job reach that only `pack` holds goes into a pack under `extra`
   * (reclaim.rs collect). The engine keeps the job by `key`: the same job started again is
   * collected, never rewritten.
   */
  | ({
      kind: "rewrite";
      pack: string;
      roots: JobRoots;
      key: string;
      extra: string;
      /**
       * Key for a pack of the live entries only roots past `visible` reach, which repo lists
       * hidden: stored only when there are some. Only with `visible`.
       */
      kept?: string;
      /**
       * Key for a pack of what kept roots (past `visible`) that moved since the engine's record
       * newly reach and only `pack` holds, which repo lists hidden (reclaim.rs collect): stored only
       * then. Only with `visible`; without it such a collect fails rather than list them for clones.
       */
      extraKept?: string;
    } & Split)
  /**
   * A read-only connectivity check from the roots stored at `rootsKey` (reclaim.rs check), over
   * exactly the listed packs: every object they reach that no listed pack holds, and with the split,
   * every object a visible root reaches that only a hidden pack holds (set apart), each named with
   * its root. Writes nothing; an administrator's, to say of a repository which objects it lost.
   */
  | ({ kind: "check"; roots: JobRoots } & Split)
  /**
   * What still holds `commit`, of the roots stored at `rootsKey` (reaches.rs): read-only, for
   * removing a commit for good. With `files`, also exact copies of the files it brought in, held by
   * roots that don't reach it: that costs a scan's walk, and without it the answer is one walk over
   * the commits (git/git: 1.4 s, against 27 s).
   */
  | { kind: "reaches"; rootsKey: string; commit: string; files: boolean }
  /**
   * A clone's cover (cover.rs; program design/clone-cover.md, design/cover-base.md): one pack of what
   * the roots at `rootsKey` reach, stored at `key` (`<repo>/cover-<name>.pack`) for full clones to
   * stream when the live packs can't be. A base (`index`) has its pack index stored beside it; a rest
   * (`beyond`) leaves out what the base at `beyond.key` holds and what `beyond.tip` reaches, so the
   * two streamed back to back hold nothing twice. Neither: everything the roots reach.
   */
  | {
      kind: "cover";
      rootsKey: string;
      key: string;
      index?: true;
      beyond?: { key: string; tip: string };
      /**
       * A whole cover built as a flight (program cover-flight.md): its parts at `<prefix>/<n>`,
       * each after part 0 (PART0) `size` bytes, so the clones waiting for it follow it as it's
       * written. Its flight's hash is sha256 of `<prefix>\nr2`. Never with `index` or `beyond`.
       * `sources`: re-headed from these stored packs, oldest first, each with its length (the
       * engine's rehead.rs), rather than counted and built; each one the job's grant lends.
       */
      flight?: {
        prefix: string;
        size: number;
        sources?: { key: string; bytes: number }[];
      };
    }
  /**
   * Build the code search index of `target` (search.rs index): from `base` and its `segments`
   * when given, adding what changed since, else whole. New segments go to R2 under `prefix`
   * (`search/<repo>/<id>`), at most SEARCH_MAX_SEGMENTS in all, merged geometrically, so a query
   * reads a bounded number. One build per repository at a time: another answers "indexing".
   */
  | {
      kind: "index";
      target: string;
      base: string | null;
      segments: SearchSegment[];
      prefix: string;
    }
  /**
   * The repository's mirror: githost's own push of `refs` to `remote` (crates/engine push.rs), with the
   * saved key `key` (given to the mirror; its value never leaves the key door). Fast-forwards only: a
   * mirror never forces.
   */
  | {
      kind: "mirror";
      repoId: number;
      remote: MirrorRemote;
      refs: [string, string][];
      key: MirrorKey;
    };

/** Where a mirror pushes: `https://<host>/<path>.git`. */
export interface MirrorRemote {
  host: string;
  /** `owner/name`. */
  path: string;
}

/** The saved key a mirror pushes with, as the keys object lists it for a stand-in. */
export interface MirrorKey {
  key: string;
  name: string;
  shape: { prefix: string; length: number; alphabet: string };
  hosts: string[];
}

/** A code search index segment in R2 (search.rs SegRef): `search/<repo>/<name>.seg`. */
export interface SearchSegment {
  key: string;
  docs: number;
  bytes: number;
}
/** The most segments an index holds (search.rs merges geometrically past it). */
export const SEARCH_MAX_SEGMENTS = 8;
/** An index build's answer: the manifest after it, and the segments it superseded. */
export interface IndexResult {
  /** The commit indexed. */
  indexed: string;
  segments: SearchSegment[];
  /** Segment keys no longer in the manifest: garbage once the new one is swapped in. */
  drop: string[];
  stats: Record<string, unknown>;
}

/**
 * POST /search/query: a code search over this repository's index (search_query.rs), under a `search`
 * grant. `segments` are the manifest's keys (at most twice SEARCH_MAX_SEGMENTS, each under `search/<repo>/`),
 * `commit` the one they index. `q` is the query text past repo's qualifiers, as GitHub reads it.
 */
export interface SearchCodeRequest extends Granted {
  commit: string;
  segments: string[];
  q: string;
  page: number;
  per_page: number;
}
/** The engine's answer (the gateway's search/api.ts EngineQueryResult); a query it can't read is a 422. */
export interface SearchCodeResult {
  total_count: number;
  incomplete_results: boolean;
  /** Files in what was searched indexed by path only (over 1 MiB, binary or minified). */
  path_only?: number | undefined;
  items: SearchCodeItem[];
}
/** A commit commit search found: the commit whole, and its score (1 without words). */
export interface SearchCommitItem {
  oid: string;
  tree: string;
  parents: string[];
  author: CodeSignature;
  committer: CodeSignature;
  message: string;
  score: number;
}
export interface SearchCodeItem {
  repo: string;
  path: string;
  sha: string;
  language: string | null;
  score: number;
  matches: { line: number; text: string; ranges: [number, number][] }[];
  /** Every matching line, of which `matches` shows the first 5. */
  match_lines?: number | undefined;
  /** False when the file is indexed by path only: its content can't match. */
  content_indexed?: boolean | undefined;
}

/** What each job answers, in its report (today's engine JSON). */
/** A check's answer (reclaim.rs walk_missing). */
export interface CheckResult {
  /** Objects the roots reach, found or not. */
  objects: number;
  roots: number;
  /** Objects missing, all of them. */
  missing_total: number;
  /** False when more were missing or set apart than the lists name (CHECK_MISSING, 250 each). */
  complete: boolean;
  /** The first missing objects, each with the root it hangs from (`is_root`: the root itself). */
  missing: { id: string; root: string; is_root: boolean }[];
  /**
   * Objects a visible root reaches that only a hidden pack holds: stored, but a clone or a push that
   * needs one fails. 0 and [] from an engine from before the split's check.
   */
  set_apart_total: number;
  set_apart: { id: string; root: string; is_root: boolean }[];
  /**
   * The walked trees' entries whose names a push is now refused for (githost_commit's check_name), by
   * kind: counts alone, never a name or a path. Absent from an engine from before the count.
   */
  names?: NameCounts | undefined;
}
/** Entries by the rule their names break (githost_commit's NameFault). */
export interface NameCounts {
  /** `.git` in a spelling a file system reads as one. */
  dot_git: number;
  /** A `.gitmodules` that's a symlink. */
  linked_gitmodules: number;
  /** Past 255 bytes. */
  too_long: number;
  /** Empty, `.`, `..`, or a `/` inside. */
  other: number;
}
/** What holds a commit (reaches.rs), or what the id is when it isn't a commit's. */
export type ReachesResult = HoldsResult | NotCommitResult;

/** A cover job's answer (cover.rs): the pack stored at `key`, its header's count and its length. */
export interface CoverResult {
  key: string;
  objects: number;
  bytes: number;
  /** A cover built as a flight: its parts, `<prefix>/<n>` for n below `parts`, `total` bytes. */
  parted?: PartedPack;
  /** Re-headed from its sources (rehead.rs), nothing counted; absent for a counted cover. */
  reheaded?: true;
  /** The engine's account of its time, in ms: filling packs, waiting for the gate, building. */
  ms?: CoverTimes;
}

/** A cover's time as the engine spent it, in ms (cover.rs). */
export interface CoverTimes {
  fill: number;
  wait: number;
  build: number;
}

/** A mirror's push (push.rs): each ref's outcome, and what it cost. */
export interface MirrorResult {
  refs: {
    ref: string;
    old: string;
    new: string;
    ok: boolean;
    message: string;
  }[];
  unpack?: string;
  upToDate?: boolean;
  bytes: number;
  ms: number;
}
/** The id asked about is a tag's, a tree's or a file's: nothing here says what holds it. */
export interface NotCommitResult {
  commit: string;
  kind: "tag" | "tree" | "blob";
  stored: boolean;
  /** The commit a tag names. */
  names: string | null;
}
/** The lists are cut to fit a queue message; the totals aren't. */
export interface HoldsResult {
  commit: string;
  /** Null when the engine has no such object: a commit gone for good, or one that never was. */
  kind: "commit" | null;
  /** Whether a listed pack has it: false once it's gone from storage, not only unreachable. */
  stored: boolean;
  roots: number;
  /** The roots that reach it. */
  holding: string[];
  holding_total: number;
  /** Roots whose history isn't all stored: whether they reach it can't be known. */
  broken: string[];
  broken_total: number;
  /** Files it brought in, and how many of them were looked for elsewhere (0 unless `files`). */
  files_total: number;
  files_checked: number;
  /** Its own trees that aren't stored: above 0, it brought in files nobody could look for. */
  files_unread: number;
  copies_total: number;
  /** Trees and commits of the other roots that aren't stored: above 0, there may be copies nobody could see. */
  copies_unread: number;
  /** Each copy's blob id, its path, and one root that holds it there without reaching the commit. */
  copies: { id: string; path: string; root: string }[];
}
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
    /** Of `live`, the bytes only roots past `visible` reach. Absent from an engine before it. */
    hidden?: number;
    /** Entries an older pack holds (exact). */
    duplicates: number;
  }[];
  reachable: number;
  /** Roots the engine couldn't find. */
  missing: number;
  /** Whether it was asked for `hidden` (an engine before it never says). */
  split?: boolean;
  /** The key its reachable set was stored under: the job's `reach`; absent from an engine before it. */
  reach?: string;
}
/** `objects: 0`: nothing of the pack is live, nothing stored. */
export interface RewriteResult extends RepackResult {
  /** Reachable entries left to an older pack holding them: the copy has no cut then. */
  deduplicated: number;
  /**
   * Packs of what roots that moved during the job reach that only the rewritten pack held; `hidden`
   * for what only kept roots reach (the job's `extraKept`), which repo lists hidden.
   */
  extras: (RepackResult & { hidden?: boolean })[];
  /**
   * The pack of what only roots past `visible` reach, null when there was none: present only when
   * the job asked for it (`kept`) and the engine knows how. Absent, the output holds it all.
   */
  kept?: RepackResult | null;
}

/**
 * POST /adopt: bring objects from another repository of the network into this one (a fork's pull
 * request head into its base; a parent's branch into a fork). A `push` grant whose `read` holds the
 * source's prefix, and whose keys are the source's packs and this repository's own: only what those
 * hold of `have` is left out. Synchronous: the caller waits on it (forks.rs adopt).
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
  /** Most bytes the new pack may have; a larger one isn't stored (`tooLarge`). Absent: no limit. */
  maxBytes?: number | undefined;
}
/**
 * `objects: 0`: nothing stored: nothing new; with `tooLarge`, more than `maxBytes`; with
 * `headMissing`, a head that none of the listed packs hold, which the same packs answer again.
 */
export interface AdoptResult extends Forgotten {
  key: string;
  objects: number;
  bytes: number;
  duplicates: number;
  commits: string[];
  fastForward: boolean;
  tooLarge: boolean;
  headMissing: boolean;
}

/**
 * A job not reported by then is refused at repo's swap (packs/swap, scheduled at it), and its
 * output, if one comes later, is garbage. The engine holds a memory restart for a running job
 * until then at most (restart.ts `restartAt`).
 */
export const JOB_DEADLINE_MS = 30 * 60_000;

/** The longest any job's deadline runs: under the engine's KEPT_FOR (jobs.rs, 2 hours), so an answer still waits. */
export const JOB_DEADLINE_MAX_MS = 110 * 60_000;

/** Pack bytes a job's deadline grows a minute for, past JOB_DEADLINE_MS: about 2 MiB/s. */
const JOB_DEADLINE_BYTES_PER_MINUTE = 128 * 1024 * 1024;

/**
 * The deadline of a job over `bytes` of packs (its Sizing): JOB_DEADLINE_MS, a minute more per
 * JOB_DEADLINE_BYTES_PER_MINUTE, at most JOB_DEADLINE_MAX_MS. Repo and the Engine DO each work it
 * out from the same Sizing, so neither gives up on a job the other still waits for. A flat 30
 * minutes refused every scan of githost/githost (4.4 GiB in 2,000+ packs) 8 to 122 s before the
 * engine finished it, every half hour, and nothing past the scan ever ran (2026-12-17).
 */
export function jobDeadlineMs(bytes: number): number {
  const more =
    Number.isFinite(bytes) && bytes > 0
      ? Math.floor(bytes / JOB_DEADLINE_BYTES_PER_MINUTE) * 60_000
      : 0;
  return Math.min(JOB_DEADLINE_MS + more, JOB_DEADLINE_MAX_MS);
}

/**
 * The largest engine disk (standard-4, a reader's too; engine-size.ts ENGINE_DISK says it from
 * here): a repository whose packs are larger can't be filled onto any engine, so RepoDomain never
 * sends its clone there (the engine refuses one at its first range anyway: main.rs `Room`).
 * Program cover-flight.md, "the disk ceiling".
 */
export const LARGEST_ENGINE_DISK = 20e9;

/** Most packs a clone streams beside a cover, and most R2 gets one concat makes: the route table's. */
export { MAX_CONCAT, MAX_CONCAT_GETS } from "./routes.ts";

/**
 * Most bytes a clone's tail may be (POST /tail, the engine's tail.rs MAX_TAIL_BYTES): what its
 * wants reach beyond the cover it streams, built by the engine and spliced after the cover by
 * POST /packs/concat. Held once, as the chunks it came in, by RepoService and by EngineService: an
 * isolate serves many requests within one 128 MB, so ten tails at once there stay under 100 MB
 * (rev-eng). A tail is a few pushes between rest renewals; past it the engine builds the clone.
 */
export const MAX_TAIL_BYTES = 8 * 2 ** 20;

/**
 * Most bytes one POST /packs/concat carries; repo's stream plans send a larger fetch to the
 * engine (packs/plan.ts). A concat is one invocation of EngineService, of RepoService that pipes
 * it, and of git that frames it, so its CPU grows with its bytes in each, and past a Worker's CPU
 * limit the runtime cuts the pack off mid-stream: the client reads "early EOF". MAX_STREAM_PACKS
 * full packs at the default merge cap fit, and the bytes' CPU, at STREAM_CPU_MS_PER_GIB times
 * STREAM_CPU_MARGIN, fits each of those Workers' `cpuMs` (test/stream-cost.test.ts).
 */
export const MAX_STREAM_BYTES = 32 * 2 ** 30;

/**
 * CPU a streamed fetch costs the busiest Worker on its path per GiB it carries (ms), measured on
 * the system in workerd under Miniflare, over what handing the body on untouched costs (program
 * projects/platform/tools/stream-cpu, 2026-12-15): EngineService's concat, 1 MiB BYOB slices and
 * DigestStream SHA-1, 1.3 s; git's side-band framing on 1 MiB slices (apps/git/src/sliced.ts),
 * 0.5 s; RepoService's pipe, none to measure. git stepping once a 4 KiB piece cost 8 s, and
 * hashing in wasm cost 2.1 s on the gateway. Each Worker is held to this alone.
 */
export const STREAM_CPU_MS_PER_GIB = 1300;

/** How much more a production core, and R2 handing over the bytes, may cost than measured. */
export const STREAM_CPU_MARGIN = 4;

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

/**
 * POST /revive, under a job grant: packs put back (the update's guard, repo's reclaim putBack),
 * whose keys a rewrite's forget tombstoned. The Container lifts each tombstone, so fills fetch the
 * pack again. At most MAX_SCOPE_LIST keys, each under the grant's repository.
 */
export interface ReviveRequest extends Granted {
  revive: string[];
}

/**
 * Which of `revive` the Container lifted the tombstone of (or found none for): repo lists a pack put
 * back only once its key is here. An engine from before /revive answers 404, and a Container from
 * before `revive` answers none: either way repo asks again later, and lists nothing meanwhile.
 */
export interface ReviveResult extends Forgotten {
  revived: string[];
}

/**
 * POST /import: an import's upload, once its parts are in R2 and the upload is complete: the
 * Container reads it back through egress (GET /internal/imports/<object>), indexes and checks a
 * pack or a git bundle (v2, v3) as it does a push's, and stores the pack at `key`. The upload is
 * held by the repository (repo's imports aspect), not by the engine.
 */
export interface ImportRequest extends Granted, Sizing {
  /** The uploaded object, `<repo>/<uuid>`: R2 `tmp/imports/<repo>/<uuid>`. */
  object: string;
  /** Where the pack goes, under the grant's write prefix. */
  key: string;
  /** Ids the import must provide besides a bundle's own refs (the asked updates' new values). */
  tips: string[];
  /**
   * The checks a push gets that need the objects (receive-pack's protect and path grants), for
   * the import's updates: the asked ones as [ref, old, new] with old resolved (null: the bundle's
   * own refs, their old values from `current`, a ref not there a creation).
   */
  updates: [string, string, string][] | null;
  current: [string, string][];
  /** The default branch and its tip: what new branches compare against; null: unborn. */
  head: { ref: string; oid: string } | null;
  /** A path-limited writer's scopes (pathgrant.rs Spec: `{s: paths[][]}`), for one only. */
  pathGrant: { s: string[][]; n?: string[] } | null;
}
/** A bundle's own refs, which are the updates when none are asked. */
export interface ImportedRef {
  ref: string;
  oid: string;
}
/** POST /import's answer: a receive's, and the bundle's refs (empty for a pack). */
export interface ImportResult extends ReceiveResult {
  refs: ImportedRef[];
}

// --- EngineService (WorkerEntrypoint, stateless: R2's single writer besides the Container) ---

/**
 * A pack stored in parts, `<prefix>/<n>` for n below `parts`, `total` bytes together: a cover
 * written as a flight (program cover-flight.md). Its prefix is the scope's key for it.
 */
export interface PartedPack {
  prefix: string;
  parts: number;
  total: number;
}

/** POST /packs/concat: the scope's packs back to back as one pack, no inflation. */
export interface ConcatRequest extends Granted {
  /**
   * The packs to stream, a subset of the scope's keys, oldest first; their summed object count. A
   * key is a whole pack; a parted pack is read part by part. One R2 get per key and per part, at
   * most MAX_CONCAT_GETS in all.
   */
  packs: (string | PartedPack)[];
  objects: number;
}

/**
 * POST /tail (EngineDomain, forwarded to the Container's tail.rs): what `wants` reach beyond a
 * cover's `haves`, less every object the covers `exclude` names hold (their stored indexes), as a
 * whole pack of at most MAX_TAIL_BYTES: 413 `tail-too-large` past it. Built from the grant's packs,
 * which RepoDomain chooses as an ordinary fetch's for the reader, never wider.
 */
export interface TailRequest extends Granted {
  wants: string[];
  /** The cover's heads, and its base's tip. */
  haves: string[];
  /** The covers it streams, base first: 1 or 2 keys under the grant's repository. */
  exclude: string[];
}

/**
 * POST /packs/delete: collection, of keys under the grant's write prefix only. ≤ 1,000: packs
 * (`<repo>/<name>.pack`), a job's roots, and code search's segments (`search/<repo>/<name>.seg`).
 */
export interface DeleteRequest extends Granted {
  keys: string[];
}

/**
 * POST /packs/put (framed: this head, then the index's `index` bytes if it has one, then the pack's
 * `bytes` bytes; or with `indexAfter`, the pack's bytes and then the index's): a pack Repo built
 * itself (a server-side commit's, commit.wasm), or one RepoService made of an uploaded file as it
 * streamed (blob-pack.ts), stored at `key` under the push grant's write prefix, with its index beside
 * it. Never over an existing object: a second put of the key is 409.
 */
export interface PutRequest extends Granted {
  key: string;
  bytes: number;
  /** The pack's version 2 index's length (service.ts MIN_INDEX..MAX_INDEX): a job's roots have none. */
  index?: number | undefined;
  /** The index follows the pack: one made while it streams knows its index only at its end. */
  indexAfter?: true | undefined;
}

/**
 * POST /logs/put (framed): a CI job's log, `bytes` long (at most logs.ts MAX_LOG), stored at `key`,
 * the one log the grant's scope names (`ci/<repo>/logs/<job id>`), under a `log` grant that writes.
 */
export interface LogPutRequest extends Granted {
  key: string;
  bytes: number;
}

/** POST /logs/range: `length` bytes at most (logs.ts MAX_LOG_RANGE) of the log at `key`, from `from`. */
export interface LogRangeRequest extends Granted {
  key: string;
  from: number;
  length: number;
}

/** POST /logs/get: the whole log at `key`, under a `log` grant naming it. */
export interface LogGetRequest extends Granted {
  key: string;
}

/**
 * POST /logs/delete: expired CI logs and logs ZIPs deleted in one batched R2 call, under a `log`
 * grant that writes the repository, whose scope's keys are exactly `keys` (logs.ts logDeleteRoute):
 * 1 to logs.ts MAX_LOG_DELETE (1000), each `ci/<repo>/logs/<job id>` or
 * `ci/<repo>/logs-zip/<run>/<attempt>`.
 */
export interface LogsDeleteRequest extends Granted {
  keys: string[];
}

/**
 * POST /logs/parts: a running job's live log parts, under a `log` grant whose scope's keys are
 * exactly `keys`, 1 to logs.ts LIVE_PAGE, each `ci/<repo>/logs/<job id>/parts/<seq>`.
 */
export interface LogPartsRequest extends Granted {
  keys: string[];
}

/** /logs/parts' answer: each part's text in the order asked, "" for one not stored. */
export interface LogParts {
  texts: string[];
}

/** A whole log: its bytes as a stream, and its size (the stream's length). */
export interface LogBody {
  body: ReadableStream<Uint8Array>;
  size: number;
}

/** A log range's answer: the bytes as stored (perhaps ending inside a character), and the log's size. */
export interface LogRange {
  bytes: Uint8Array;
  size: number;
}

/** One job of a run attempt's logs ZIP: its stored log's key, its name, and when it completed. */
export interface LogsZipJob {
  /** `ci/<repo>/logs/<job id>`, one of the grant's scope's keys. */
  key: string;
  /** The job's name, which its entry's name is made from (logzip.rs entry_name). */
  name: string;
  /** When the job completed, ms since the epoch: its entry's time. */
  at: number;
}

/**
 * POST /logs/zip (EngineDomain): a run attempt's logs as one ZIP, built by the Container, which
 * reads each job's log through its egress and writes the ZIP to `key`
 * (`ci/<repo>/logs-zip/<run>/<attempt>`) as it reads. Under a `log` grant that writes the
 * repository, whose scope's keys are exactly `key` and the jobs' (logs.ts zipOf). At most
 * logs.ts MAX_ZIP_JOBS jobs, in the run's order.
 */
export interface LogsZipRequest extends Granted {
  key: string;
  jobs: LogsZipJob[];
}

/** POST /logs/zip's answer: the ZIP's key, its size, and how many logs it holds. */
export interface LogsZipResult {
  key: string;
  bytes: number;
  entries: number;
}

/** POST /packs/list: one page of the orphan sweep under the grant's write prefix. */
export interface ListRequest extends Granted {
  cursor: string | null;
  /**
   * What it lists under the grant's write prefix: its packs (absent), its code search segments,
   * whose keys come back whole (`search/<repo>/<name>.seg`, as delete takes them), or its flights'
   * parts (`flights/<repo>/<flight>/<part>`, whole too: clone-via-r2.md).
   */
  area?: "search" | "flights" | undefined;
}
export interface ListPage {
  objects: { key: string; uploaded: number; size: number }[];
  cursor: string | null;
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
  /** A scan's, rewrite's or check's roots as EngineDomain gave them (RootsRead); absent before it. */
  roots?: RootsRead;
  /** The job's answer, or why it failed. */
  result:
    | { ok: true; kind: "repack"; value: RepackResult }
    | { ok: true; kind: "scan"; value: ScanResult }
    | { ok: true; kind: "rewrite"; value: RewriteResult }
    | { ok: true; kind: "index"; value: IndexResult }
    | { ok: true; kind: "check"; value: CheckResult }
    | { ok: true; kind: "reaches"; value: ReachesResult }
    | { ok: true; kind: "cover"; value: CoverResult }
    | { ok: true; kind: "mirror"; value: MirrorResult }
    | { ok: false; error: string };
}

/**
 * Most bytes of a report sent whole on githost-pack-jobs: under a Queues message's 128 KB, with room
 * for the envelope. A scan's answer has a line per pack (about 140 bytes), so a repository past
 * about 800 packs outgrew it, its send threw, and every scan was refused at its deadline, its answer
 * lost (githost/githost, 2,000+ packs, 2026-12-17).
 */
export const REPORT_INLINE_MAX = 100 * 1024;

/**
 * A report too large to send whole (REPORT_INLINE_MAX): the whole report stored in R2 at `stored`
 * (reportKey), which repo's consumer reads back and deletes. `tmp/` expires, so one never delivered
 * goes in a day.
 */
export interface StoredPackJobReport {
  repo: string;
  job_id: string;
  kind: Job["kind"];
  stored: string;
}

/** Where job `jobId` of repository `repo` keeps a report too large to send whole. */
export const reportKey = (repo: string, jobId: string): string =>
  `tmp/reports/${repo}/${jobId}.json`;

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
/** The header that marks a reader's try with no second choice after it (RepoService's spill). */
export const LAST_CHOICE = "x-githost-last-choice";
/** The refusal's type when a reader has no room: RepoService tries its second choice on it. */
export const READER_BUSY = "reader-busy";

/** repo's access to the readers (engine-reader.ts), addressed by name (`reader-<i>`). */
export interface ReaderAccess {
  EngineReader: DurableObjectNamespace;
}

/**
 * A reader, chosen by RepoService (repo's git/readers.ts): POST /upload-pack, as EngineDomain's.
 * `lastChoice`: nothing comes after this try, so a full reader waits for room rather than refuse
 * at once. A refusal for room is an HttpError 503 of type `reader-busy`.
 */
export interface EngineReaderClient {
  uploadPack(
    access: ReaderAccess,
    reader: string,
    head: UploadPackHead,
    request: ReadableStream<Uint8Array> | Uint8Array,
    lastChoice: boolean,
  ): Promise<UploadPackResult & Forgotten>;
  /** POST /flight/follow on the reader that built it; "unknown" when its engine has no such flight. */
  follow(
    access: ReaderAccess,
    reader: string,
    head: UploadPackHead,
    req: FollowRequest,
  ): Promise<ReadableStream<Uint8Array> | "unknown">;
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
  /**
   * POST /tail: a clone's tail, whole, as the chunks it came in (never joined: one copy), at most
   * MAX_TAIL_BYTES in all; an HttpError when the engine refused it.
   */
  tail(access: DomainAccess, req: TailRequest): Promise<Uint8Array[]>;
  /**
   * POST /flight/follow: the flight's events as NDJSON (FlightEvent), under the same grant as the
   * upload-pack that answered it; "unknown" when the engine has no such flight (404).
   */
  follow(
    access: DomainAccess,
    head: UploadPackHead,
    req: FollowRequest,
  ): Promise<ReadableStream<Uint8Array> | "unknown">;
  /** POST /code/:action. */
  code(access: DomainAccess, req: CodeRequest): Promise<CodeResult>;
  /** A code search; an HttpError 422 when the engine can't read the query. */
  searchCode(
    access: DomainAccess,
    req: SearchCodeRequest,
  ): Promise<SearchCodeResult>;
  /** POST /jobs: 202 once accepted; the result comes as a PackJobReport. */
  startJob(access: DomainAccess, req: JobRequest): Promise<JobAccepted>;
  /** POST /adopt. */
  adopt(access: DomainAccess, req: AdoptRequest): Promise<AdoptResult>;
  /** POST /import. */
  importPack(access: DomainAccess, req: ImportRequest): Promise<ImportResult>;
  /** POST /warm. */
  warm(access: DomainAccess, req: WarmRequest): Promise<void>;
  /** POST /revive. */
  revive(access: DomainAccess, req: ReviveRequest): Promise<ReviveResult>;
  /** POST /logs/zip: a run attempt's logs built into one ZIP in R2. */
  logsZip(access: DomainAccess, req: LogsZipRequest): Promise<LogsZipResult>;
}

/** EngineService. */
export interface EngineServiceClient {
  /**
   * POST /packs/concat: the pack stream; with `tail` (a whole pack from POST /tail), its entries
   * after the packs', counted in the header: `tailBytes` longer than concatBytes says. The tail's
   * chunks are taken out of `tail` (it's left empty) once the body holds them, so a tailed clone
   * holds its tail once while the call waits, not twice.
   */
  concat(
    access: ServiceAccess,
    req: ConcatRequest,
    tail?: Uint8Array[],
  ): Promise<ReadableStream<Uint8Array>>;
  deleteKeys(
    access: ServiceAccess,
    req: DeleteRequest,
  ): Promise<{ deleted: number }>;
  list(access: ServiceAccess, req: ListRequest): Promise<ListPage>;
  /** POST /packs/put: `pack` stored at `req.key`, and its `index` beside it when it has one. */
  put(
    access: ServiceAccess,
    req: Omit<PutRequest, "bytes" | "index">,
    pack: Uint8Array,
    index?: Uint8Array,
  ): Promise<{ key: string; bytes: number }>;
  /**
   * POST /packs/put, streamed: `body`, `req.bytes` long, stored at `req.key` (a reclaim job's
   * roots, under its job grant).
   */
  putStream(
    access: ServiceAccess,
    req: PutRequest,
    body: ReadableStream<Uint8Array>,
  ): Promise<{ key: string; bytes: number }>;
  /** POST /logs/put: `log`, `req.bytes` long, stored at `req.key`. */
  logPut(
    access: ServiceAccess,
    req: LogPutRequest,
    log: ReadableStream<Uint8Array>,
  ): Promise<{ key: string; bytes: number }>;
  /** POST /logs/parts: a running job's live log parts, LIVE_PAGE at most. */
  logParts(access: ServiceAccess, req: LogPartsRequest): Promise<LogParts>;
  /** POST /logs/range: a bounded range of a stored log, and its size. */
  logRange(access: ServiceAccess, req: LogRangeRequest): Promise<LogRange>;
  /** POST /logs/get: the whole stored log, streamed, and its size. */
  logGet(access: ServiceAccess, req: LogGetRequest): Promise<LogBody>;
  /** POST /logs/delete: the grant's logs and logs ZIPs deleted; how many keys it took. */
  logsDelete(
    access: ServiceAccess,
    req: LogsDeleteRequest,
  ): Promise<{ deleted: number }>;
}

/**
 * How a job its engine lost ends: the container stopped under it, or restarted and forgot it. Not the
 * job's own failure, so a caller may ask for it again (RepoDomain's covers do, once: cover-ops.ts).
 */
export const JOB_LOST = {
  stopped: "the engine stopped: the job was lost",
  restarted: "the engine doesn't know the job: it restarted",
} as const;

/** Whether a job's `error` (or a message quoting it) says its engine lost it: JOB_LOST's words. */
export function jobLost(error: string): boolean {
  return Object.values(JOB_LOST).some((words) => error.includes(words));
}

/**
 * The length of POST /packs/concat's answer over packs of these stored sizes: one 12-byte header for
 * all, each pack's entries (its own header and 20-byte trailer left out), one new 20-byte trailer.
 * repo sends it to git as the pack's `bytes`, which git counts what it relays against, so it must be
 * the concat's length exactly (test/concat-workerd.test.ts holds it to service.ts concatenated).
 */
export function concatBytes(sizes: readonly number[]): number {
  return 12 + sizes.reduce((n, b) => n + b - 32, 0) + 20;
}

/** What a tail of `bytes` (a whole pack) adds to a concat's length: its entries. */
export function tailBytes(bytes: number): number {
  return bytes - 32;
}
