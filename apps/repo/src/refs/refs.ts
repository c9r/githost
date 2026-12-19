// The refs aspect's types: a repository's refs, the commands a push, merge or commit runs against
// them, and their results. The compare-and-swap runs inside the caller's transactionSync, with the
// pack row (plat-pack's receive) or the merge's commit, so refs never point at objects not listed.
import type * as Acts from "../acts/acts.ts";
import type * as Repo from "../repo/repo.ts";

/** The all-zero id: a ref that doesn't exist (as `old`, a create; as `new`, a delete). */
const ZERO_OID = "0".repeat(40);

/** Where an agent's unpushed work is saved when its session ends: `ended/<login>/<time>`. */
const ENDED = "refs/heads/ended/";

/** Saved work: a push of it starts nothing (no workflow, no `pushed` hook), whoever it's read by. */
const isEnded = (ref: string): boolean => ref.startsWith(ENDED);

interface RefVal {
  readonly name: string;
  readonly oid: Repo.Oid;
  /** An annotated tag's target, or null. */
  readonly peeled: Repo.Oid | null;
}

/** One ref's move: from `old` (what the caller saw) to `new`. */
interface RefCommand {
  readonly name: string;
  readonly old: Repo.Oid;
  readonly new: Repo.Oid;
  readonly peeled?: Repo.Oid | null | undefined;
  /**
   * Whether the update rewrites history (the engine's force-push check, protect.rs): undefined
   * counts as forced, so an unchecked update keeps the tip it replaces (kept_tips); false, a
   * fast-forward, keeps nothing.
   */
  readonly forced?: boolean | undefined;
  /** This update's reason when it isn't the write's (a push's bypass of a pull request requirement). */
  readonly reason?: Repo.RefReason | undefined;
  /**
   * The parts of the branch's rule this update was let past, by GitHub's rule names (`pull_request`,
   * `non_fast_forward`, `creation`): written to the audit log with it. Absent or empty: none.
   */
  readonly skipped?: readonly string[] | undefined;
  /**
   * The paths this update changes, as its writer knew them (a push's engine paths, a server-side
   * commit's edits); null or absent: unknown, which readers (watches, overlap) treat as wide, or
   * ask the engine for. Only branch updates carry it.
   */
  readonly changed?: RefChanged | null | undefined;
}

/**
 * What a ref update changes: at most CHANGED_MAX paths (watches.ts), sorted. `truncated`: there
 * were more, so the update changed somewhere not listed; never read as "only these". `oids`, when
 * the writer knew them, each path's [before, after] blob id (the zero id: no file), in `paths`' order.
 */
interface RefChanged {
  readonly paths: readonly string[];
  /**
   * Those of `paths` this update set back to the default branch's version (overlap.rs `reverted`):
   * changed against the old tip (a watch hears them), but no longer the branch's own work.
   */
  readonly reverted: readonly string[];
  readonly oids: readonly (readonly [string, string])[] | null;
  readonly truncated: boolean;
}

/** A command's outcome, in git's report-status terms. */
type RefResult =
  | { readonly name: string; readonly ok: true }
  | { readonly name: string; readonly ok: false; readonly reason: string };

/** `GET /refs`: refs under `prefix` (`refs/heads/`, `refs/tags/`, or "" for all), by name. */
interface RefListQuery {
  readonly prefix: string;
  /** The last name of the previous page, or "". */
  readonly after: string;
  /** Names descending, `after` then the page's last and lowest name. */
  readonly descending?: boolean | undefined;
  readonly limit: number;
  readonly skip?: number | undefined;
}

/** `GET /refs/branches`: a branch, and whether a protection rule covers it. */
interface Branch {
  /** Without refs/heads/. */
  readonly name: string;
  readonly oid: Repo.Oid;
  readonly protected: boolean;
}

/** `GET /refs/branches?page=&per_page=&protected=`: GitHub's branch list, by name. */
interface BranchQuery {
  /** 1-based. */
  readonly page: number;
  readonly perPage: number;
  /** Only the protected (true) or unprotected (false) ones; null for all. */
  readonly protected: boolean | null;
}

/** A page of branches, and how many the query matches in all. */
interface BranchPage {
  readonly items: readonly Branch[];
  readonly total: number;
}

/** `GET /refs/counts`: the repository home's branch and tag counts. */
interface RefCounts {
  readonly branches: number;
  readonly tags: number;
}

/** The code commit under one or more issue commits, and how many of those there are. */
interface StandsFor {
  readonly oid: string;
  readonly since: number;
}

/** Who moves the refs and why: recorded on each command's ref_log row. */
interface RefWrite {
  /**
   * Everything the new tips reach was found in packs a clone is given, never a hidden one: a git
   * push whose receive found what it names in unmarked packs (clone-carries.md, step 2), or a
   * commit or merge made here only from trees roots a clone may reach already hold, and what it
   * stores itself (readable-ops visibleAmong). Absent: it may reach into a hidden pack, which is
   * then marked until reclaim's scan looks, unless every new tip is such a root already.
   */
  readonly visibleOnly?: true | undefined;
  /** Who writes, and what their credential let them (acts.ts); Acts.nobody for githost's own. */
  readonly act: Acts.Def;
  readonly reason: Repo.RefReason;
  /** The session its writer gave: a push's option, or the seal's. A claim, where the act's isn't. */
  readonly session: string | null;
  /**
   * The write may choose an empty repository's default branch (RefsOps.mayChoose, asked of its
   * author). Absent: it doesn't, so a write that forgets to say leaves the default as it was.
   */
  readonly choosesDefault?: boolean | undefined;
  /**
   * What githost wrote, where it isn't a push: an issue or a comment. `push` hooks judge it as any
   * commit; nothing that reacts to a push does (push workflows, `push` hooks).
   */
  readonly as?: "issue" | undefined;
  /**
   * The commit this one stands for, where an issue route made it and checked that every path it writes
   * is an issue's or a question's Markdown: it changes no code, so checks and approvals there hold
   * here, and the pulls it heads move quietly. Never set for a pushed commit, whatever it changes.
   */
  readonly standsFor?: StandsFor | undefined;
  /**
   * githost made the commit on top of the branch's head (or replayed it) for whoever asked, so it
   * carries what that head changed: the log keeps their act held to the limits of whoever brought
   * that head too, and its runs get secrets only if the head's would (ci-dispatch-ops.ts ownFiles).
   * Never a push, whose pusher vouches for all of it; nothing on the default branch, whose head is
   * the repository's own.
   */
  readonly addsToHead?: true | undefined;
}

/**
 * GET /log's page. `after`: oldest first from there (acceptance's complete record); otherwise
 * newest first, before `before` (the API's and web's history).
 */
type RefLogQuery =
  | {
      readonly after: number;
      readonly limit: number;
      readonly skip?: number | undefined;
    }
  | {
      readonly before: number | null;
      readonly limit: number;
      readonly skip?: number | undefined;
      /** One ref's history only (ref_log_ref), else every ref's. */
      readonly ref?: string | undefined;
      /** Only branches and tags (refs/heads/, refs/tags/): the work, without queue places and locks. */
      readonly work?: boolean | undefined;
    };

/** What replaced a kept tip: any update that wasn't a fast-forward, a deletion, or a restore. */
/** One entry of the acceptance interface's log (GET /log?format=acceptance streams an array of them). */
interface AcceptanceLogEntry {
  /** Who made it: an acceptance agent's bare name, anyone else's login, "" for no one. */
  readonly agent: string;
  readonly ref: string;
  readonly old: string;
  readonly new: string;
}

type KeptReason = "force_push" | "deletion" | "restore";

/**
 * A kept tip: what a deletion or a non-fast-forward update replaced, kept RESTORE_WINDOW_MS from
 * `at`. `seq` is the ref_log row of that update, so who replaced it and why come from the log.
 */
interface KeptVal {
  readonly seq: number;
  readonly ref: string;
  readonly oid: Repo.Oid;
  readonly peeled: Repo.Oid | null;
  readonly at: Repo.Millis;
  readonly expiresAt: Repo.Millis;
  readonly reason: KeptReason;
  readonly by: Repo.Actor | null;
  readonly kind: "user" | "agent";
}

/** `GET /refs/kept`: one ref's kept tips (or every ref's), newest first, before `before` (a seq). */
interface KeptQuery {
  readonly ref: string | null;
  readonly before: number | null;
  readonly limit: number;
  readonly skip?: number | undefined;
}

/** A page of deleted refs: `next` is where the following page starts (a seq), null when done. */
interface KeptDeletedPage {
  readonly items: readonly KeptVal[];
  readonly next: number | null;
}

/** `POST /refs/kept/:seq/restore`: put it back at its ref, or at `ref` (a new one). */
interface KeptRestore {
  readonly ref?: string | undefined;
  /** The kept tip's name as it was listed (keptName); a restore naming another is 404, as main's. */
  readonly name?: string | undefined;
}

/** POST /refs/kept/expire's answer (202): the cutoff it took, and how many kept tips there are now. */
interface KeptExpired {
  readonly before: string;
  readonly kept: number;
}

/** DELETE /refs/kept's and /refs/kept/:seq's answer (202): how many kept tips it removes. */
interface KeptRemoved {
  readonly removed: number;
}

/**
 * A removal of kept tips before they expired: one (its ref and when it was replaced), or every one
 * kept then (both null). Never the tips' ids.
 */
interface KeptRemoval {
  readonly id: number;
  readonly ref: string | null;
  readonly replacedAt: Repo.Millis | null;
  readonly removed: number;
  /** null: a site administrator's. */
  readonly by: Repo.Actor | null;
  readonly at: Repo.Millis;
}

/** What a restore did: the ref and the tip it points at now. */
interface KeptRestored {
  readonly ref: string;
  readonly oid: Repo.Oid;
}

/** `DELETE /refs?ref=`'s answer: the ref deleted and the tip it had, kept for RESTORE_WINDOW_DAYS. */
interface RefDeleted {
  readonly ref: string;
  readonly oid: Repo.Oid;
  /** The kept tip's seq: `POST /refs/kept/:seq/restore` puts it back. */
  readonly kept: number;
}

/** GET /log's limit: the gateway's (1 to 1,000, 50 by default). */
const LOG_LIMIT_DEFAULT = 50;
const LOG_LIMIT_MAX = 1000;

/** A ref name's bytes, as main's wire crate held them (crates/wire: shorter than 1024 bytes). */
const MAX_REF_BYTES = 1024;
const utf8 = new TextEncoder();

/** A time as a kept tip's name carries it: `20260101T000000`, to the second, UTC. */
const keptStamp = (ms: number): string =>
  new Date(ms)
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "");

/** A kept tip's name: its ref, when it was replaced, and its seq (`refs/archive/heads/x/…Z-7`). */
function keptName(k: Pick<KeptVal, "ref" | "at" | "seq">): string {
  return (
    "refs/archive/" +
    k.ref.slice("refs/".length) +
    "/" +
    keptStamp(k.at) +
    "Z-" +
    String(k.seq)
  );
}

/**
 * Whether `name` is a full ref name git would take (git check-ref-format): under refs/, no empty,
 * dot-led or .lock component, none of `..`, `@{`, space, control characters or ~^:?*[\\.
 */
function isRefName(name: string): boolean {
  if (!name.startsWith("refs/") || utf8.encode(name).length >= MAX_REF_BYTES)
    return false;
  if (name.includes("..") || name.includes("@{")) return false;
  for (const ch of name) {
    const code = ch.charCodeAt(0);
    if (code <= 0x20 || code === 0x7f || "~^:?*[\\".includes(ch)) return false;
  }
  if (name.endsWith(".") || name === "refs/@") return false;
  return name
    .split("/")
    .every((c) => c !== "" && !c.startsWith(".") && !c.endsWith(".lock"));
}

/**
 * Every branch and tag `path` could start with, whole segments only, as full names: for
 * `a/b/c`, `a`, `a/b` and `a/b/c` under refs/heads/ and refs/tags/. A path that already says
 * refs/heads/ or refs/tags/ names that kind alone. No name is longer than a ref's may be.
 */
function leadingNames(path: string): string[] {
  const kind = ["refs/heads/", "refs/tags/"].find((k) => path.startsWith(k));
  const kinds = kind === undefined ? ["refs/heads/", "refs/tags/"] : [kind];
  const rest = kind === undefined ? path : path.slice(kind.length);
  const out: string[] = [];
  let name = "";
  for (const segment of rest.split("/")) {
    name += (name === "" ? "" : "/") + segment;
    if (name.length >= MAX_REF_BYTES) break;
    for (const k of kinds) out.push(k + name);
  }
  return out;
}

export type {
  AcceptanceLogEntry,
  RefVal as Val,
  RefCommand as Command,
  RefChanged as Changed,
  RefResult as Result,
  RefLogQuery as LogQuery,
  RefWrite as Write,
  StandsFor,
  RefListQuery as ListQuery,
  RefCounts as Counts,
  Branch,
  BranchQuery,
  BranchPage,
  KeptReason,
  KeptVal,
  KeptQuery,
  KeptDeletedPage,
  KeptRestore,
  KeptRestored,
  KeptExpired,
  KeptRemoval,
  KeptRemoved,
  RefDeleted as Deleted,
};
export {
  leadingNames,
  ENDED,
  isEnded,
  isRefName,
  keptName,
  ZERO_OID,
  LOG_LIMIT_DEFAULT,
  LOG_LIMIT_MAX,
};
