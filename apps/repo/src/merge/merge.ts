// The merge aspect's types: what stands between a pull request and its merge (the gate), the
// mergeability and code owners the engine computes for a (head, base tip), and auto-merge.
// Ported from the gateway's pulls/gate.ts, owners.ts and automerge.ts, with people as account ids
// and teams as team ids. The merge itself is plat-actors' MergePath (engine, hooks, ref update),
// which runs this aspect's gate first and PullsOps.recordMerged after.
import type { PlanLimit } from "@githost/lib/http-error";
import type * as Issues from "../issues/issues.ts";
import type * as Pulls from "../pulls/pulls.ts";
import type * as Repo from "../repo/repo.ts";

/**
 * Conflicting paths a check keeps per method, the first by name; `conflictCount` says how many
 * there were. The engine lists them all, so this cap bounds the stored row and every read of it.
 */
const MAX_CONFLICT_PATHS = 100;

/** How one method would merge, as the engine's `mergeability` dry run answers. */
interface MethodState {
  /** "unavailable": rebase only, past the engine's rebase limit (merge and squash still answer). */
  readonly state:
    | "up-to-date"
    | "fast-forward"
    | "clean"
    | "conflict"
    | "unavailable";
  readonly reason: string | null;
  /** The first conflicting paths, by name: at most MAX_CONFLICT_PATHS. */
  readonly conflicts: readonly string[];
  /** How many paths conflict: more than `conflicts` holds past MAX_CONFLICT_PATHS. */
  readonly conflictCount: number;
}

interface Methods {
  readonly merge: MethodState;
  readonly squash: MethodState;
  readonly rebase: MethodState;
}

/** One CODEOWNERS line that decides some changed paths: its owners, resolved to ids. */
interface OwnerSet {
  readonly pattern: string;
  /** The line's owners as CODEOWNERS names them (`@login`, `@org/team`, an email), for hints. */
  readonly names: readonly string[];
  readonly accounts: readonly Repo.AccountId[];
  readonly teams: readonly number[];
  /** Owners as CODEOWNERS names them that resolved to no account or team. */
  readonly unresolved: readonly string[];
  /** How many changed paths this line decides. */
  readonly paths: number;
  /** The first 3 of them, in path order. */
  readonly sample: readonly string[];
}

/** The code owners of a change, for one (head, base tip). */
interface Owners {
  /** The CODEOWNERS file used, or null when the base has none. */
  readonly file: string | null;
  readonly sets: readonly OwnerSet[];
  /** More sets than the engine lists: the requirement can't be met by reviews. */
  readonly truncated: boolean;
  /** Why the file was found but not read (over 3 MB), or null. */
  readonly error: string | null;
  /** Changed paths no line gives an owner, and the first 3 of them. */
  readonly unowned: number;
  readonly unownedSample: readonly string[];
}

/** What merge/compute stored for a pull: mergeability and owners at one (head, base tip). */
interface Check {
  readonly head: Repo.Oid;
  readonly tip: Repo.Oid;
  /** The commit the head and the tip share; absent, not known. */
  readonly base?: Repo.Oid | null | undefined;
  readonly methods: Methods;
  /** null until resolved (or when the base's rule doesn't ask for code owners). */
  readonly owners: Owners | null;
  readonly at: Repo.Millis;
}

/** The setting that blocks a merge. */
type BlockerRule =
  | "draft"
  | "unknown"
  | "conflict"
  | "lock_branch"
  | "required_pull_request_reviews"
  | "require_code_owner_reviews"
  | "required_conversation_resolution"
  | "required_status_checks"
  | "required_check_source"
  | "strict"
  | "merge_queue"
  | "head_gone";

interface Blocker {
  readonly rule: BlockerRule;
  /** Short: what the merge box lists. */
  readonly reason: string;
  /** What to do about it. */
  readonly hint: string;
  /** pull: blocks everyone (it decides mergeableState); you: only this caller. */
  readonly scope: "pull" | "you";
}

/** GitHub's mergeable_state. */
type MergeableState =
  | "draft"
  | "dirty"
  | "blocked"
  | "behind"
  | "unstable"
  | "clean"
  | "unknown";

/** Who the gate is asked for: the caller as can() answered, or null for a dry read. */
interface Who {
  readonly acting: Issues.Acting | null;
  /** can() set `bypass` for this base (bypass by account, by team, or as a non-enforced admin). */
  readonly bypass: boolean;
}

/** What stands between pull `number` and its merge, for `who`. */
interface Gate {
  readonly number: number;
  /** The protection pattern that applies to the base, or null when it's unprotected. */
  readonly pattern: string | null;
  /** The approvals that count toward the rule. */
  readonly approvals: readonly Repo.AccountId[];
  readonly required: number;
  /** The rule needs the head to contain the base's tip. */
  readonly strict: boolean;
  /** Mergeability is known for this head and the base's tip. */
  readonly checked: boolean;
  /** The head and base tip the gate judged: MergePath merges only if neither moved. */
  readonly head: Repo.Oid;
  /**
   * The commit approvals and checks are of, where the head is issues and comments after it: `since`
   * of them, which changed no code. Null when the head is that commit.
   */
  readonly code: { readonly oid: Repo.Oid; readonly since: number } | null;
  readonly tip: Repo.Oid | null;
  /** Blockers `who` may skip (bypass), shown and not enforced. */
  readonly bypassed: readonly Blocker[];
  readonly blockers: readonly Blocker[];
  /** Checks that aren't required failing at the head (GitHub's `unstable`). */
  readonly failing: readonly string[];
  /** The rule's required checks at the head, in its order, each as the gate read it. */
  readonly requiredChecks: readonly RequiredCheck[];
  readonly mergeableState: MergeableState;
  readonly methods: Methods | null;
}

/** A required check at the head: its context, whether githost's runner must run it, and its state. */
interface RequiredCheck extends CheckState {
  readonly runner: boolean;
}

/** A check's state at a head, as the ci aspect reads it (CiSql.checkStates). */
interface CheckState {
  readonly context: string;
  /**
   * reported: the rule wants githost's runner to produce this context and only someone's report
   * of it exists (a status, or a check run posted through the API): shown, and it doesn't count.
   */
  readonly state: "pending" | "success" | "failure" | "reported";
  /** A reported context's reporter, by login as they posted it; null when not known. */
  readonly reportedBy?: string | null | undefined;
}

/** PUT /pulls/:n/auto-merge. */
interface AutoMergeEnable {
  readonly method: Pulls.MergeMethod;
  readonly commitTitle?: string | undefined;
  readonly commitMessage?: string | undefined;
}

/** The merge box: the pull page's merge section, read beside the conversation. */
interface MergeBox {
  readonly gate: Gate;
  /** The methods the repository allows. */
  readonly allowed: readonly Pulls.MergeMethod[];
  readonly autoMerge: Pulls.AutoMerge | null;
  /** The caller may merge now (no blocker left for them). */
  readonly canMerge: boolean;
  /** The caller may turn auto-merge on or off (the repository allows it and they may merge). */
  readonly canAutoMerge: boolean;
  /** The change's code owners at the pull's head and the base's tip; null while unknown. */
  readonly codeOwners: Owners | null;
}

/** PUT /pulls/:n/merge: how, and the head the caller saw (GitHub's `sha`), refused when it moved. */
interface MergeRequest {
  readonly method: Pulls.MergeMethod;
  readonly commitTitle?: string | undefined;
  readonly commitMessage?: string | undefined;
  readonly sha?: Repo.Oid | undefined;
  /**
   * `false`: refuse rather than skip any of the base's rule, for a page where skipping it is a
   * choice of its own. Absent or `true`: skip what can() lets the caller skip, as GitHub's API does.
   */
  readonly bypass?: boolean | undefined;
}

/** PUT /pulls/:n/update-branch: how, and the head the caller saw, refused when it moved. */
interface UpdateBranch {
  readonly method: "merge" | "rebase";
  readonly expected?: Repo.Oid | undefined;
}

/** The head branch updated: its new tip, and how. */
interface UpdatedBranch {
  readonly oid: Repo.Oid;
  readonly method: UpdateBranch["method"];
}

/** A merge done: the base's new tip, and how it moved there. */
interface MergeDone {
  readonly ok: true;
  readonly oid: Repo.Oid;
  readonly method: Pulls.MergeMethod | "fast-forward";
  readonly merged: true;
  /** What of the base's rule the merger skipped (an admin's or a listed bypasser's); null: nothing. */
  readonly bypass: Issues.Bypass | null;
}

/**
 * A merge refused, as an answer with its status: 405 the gate or a conflict (`blockers`,
 * `conflicts`), 409 the head or the base moved, 403 the merger's path grants or the payer's plan,
 * 422 or 503 the engine's refusal.
 */
interface MergeRefused {
  readonly ok: false;
  readonly status: number;
  readonly type:
    | "not-mergeable"
    | "conflict"
    | "paths"
    | "over-limit"
    | "unavailable"
    /** The push hooks refused the merged tip (A-473): `message` is their lines. */
    | "hooks"
    /**
     * Secret scanning: what the merge made (its message) holds githost credentials, sent to their holders'
     * Accounts to end; `message` says where, never whose (repo/leaked.ts).
     */
    | "credentials";
  readonly message: string;
  readonly blockers?: readonly Blocker[] | undefined;
  /** The first conflicting paths, at most MAX_CONFLICT_PATHS. */
  readonly conflicts?: readonly string[] | undefined;
  /** How many paths conflict. */
  readonly conflictCount?: number | undefined;
  /** The payer's plan refused it: its numbers. */
  readonly planLimit?: PlanLimit | undefined;
}

/**
 * MergePath's refusal after the gate passed: a push hook's (its lines), or the caller's path grants
 * (the paths it may not write, as a reason). Auto-merge turns itself off with it; the queue removes
 * the entry with it.
 */
type Refusal =
  | { readonly refused: "hooks"; readonly lines: readonly string[] }
  | { readonly refused: "paths"; readonly reason: string };

export type {
  MergeRequest as Request,
  MergeDone as Done,
  MergeRefused as Refused,
  Refusal,
  MethodState,
  Methods,
  OwnerSet,
  Owners,
  Check,
  BlockerRule,
  Blocker,
  MergeableState,
  Who,
  Gate,
  CheckState,
  RequiredCheck,
  AutoMergeEnable,
  MergeBox,
  UpdateBranch,
  UpdatedBranch,
};
export { MAX_CONFLICT_PATHS };
