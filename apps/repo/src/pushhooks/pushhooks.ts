// Push hooks in Repo (program projects/platform/notebooks/hooks-port.md): a repository's
// `.githost/register.ts` registers hooks that run in the hooks leaf (apps/hooks) and can refuse a
// ref update. Named `pushhooks` apart from webhooks. The registration and its runs are this
// aspect's tables (migrations/pushhooks); the shapes the hooks leaf, the engine and repo share are
// @githost/hooks/types, main's own.
//
// Where it runs: RepoDomain's push start hands RepoService the registration (`Start`); RepoService
// calls the leaf between the engine's answer and commit (≤ 1 register and 1 judge call), and
// commit applies the verdict (`Verdict`) in its one transaction, with no call.
import type { Registration, Run } from "@githost/hooks/types";
import type * as Repo from "../repo/repo.ts";

/** Matchers, and globs per matcher, at most (crates/engine pushhooks.rs MATCHERS, GLOBS). */
const MAX_MATCHERS = 64;
const MAX_GLOBS = 32;
/** The matchers' JSON, at most (a registration past it is refused when pushed). */
const MAX_SPEC = 4096;
/** The push option an admin skips the program's hooks with. */
const SKIP_OPTION = "githost.hooks";
/** githost's built-in hook. */
const BUILTIN = "keep-comments";
const MODULE = "register.ts";
/** githost itself, for its own refusals (who may change the hooks). */
const HOST = "githost";
/** The report-status reason of a change to the hooks by someone who may not make it. */
const HOOKS_ADMIN_ONLY = "refused: only an admin can change the hooks";

/** Runs kept per repository, newest first; older ones go in the transaction that adds new ones. */
const RUNS_MAX = 10_000;
/** Runs one push may record (refs × hooks, each bounded: 21 refs, 64 hooks), at most. */
const RUNS_PER_PUSH = 21 * 64;
/**
 * New register.ts files a repository may register a UTC day: each loads a new isolate in the
 * Worker Loader, billed per unique Worker per day, so a stranger's repository can't make them
 * without end. An admin's ways out (removing register.ts, `-o githost.hooks=skip`) register nothing.
 */
const REGISTERING_PER_DAY = 100;

/** The day's registrations: how many, the limit, and when the count starts again (ms, 00:00 UTC). */
interface Registering {
  readonly count: number;
  readonly limit: number;
  readonly resets: number;
}

/**
 * What a push's start hands RepoService for judging: the stored registration and its code, the
 * day's registrations, the repository's key (the leaf's isolate id), and the pusher. RepoService
 * calls the leaf only when the engine's answer or the registration gives it something to judge.
 */
interface Start {
  readonly key: string;
  /** Who pushes, as a hook sees them. */
  readonly pusher: { readonly name: string; readonly kind: string };
  readonly registration: Registration | null;
  /** register.ts's stripped code for `registration.bundle`; null when it has none. */
  readonly code: string | null;
  readonly registering: Registering;
  /** The pusher is an admin. */
  readonly admin: boolean;
  /** A grant naming .githost/ lets this pusher change the hooks (path-gate.ts hooksGranted). */
  readonly hooksGranted: boolean;
  /** `-o githost.hooks=skip`, already allowed by start (an admin's, the only value). */
  readonly skip: boolean;
}

/**
 * What a judged write hands commit: the registration it was judged by (commit refuses the push
 * when the stored one changed meanwhile), the refs refused with their report-status reason, the
 * pusher's lines, the runs to record, and the registration to write if its ref applies.
 */
interface Verdict {
  /** The registration judged by: its tree and bundle; null: none was stored. */
  readonly judgedBy: {
    readonly tree: string;
    readonly bundle: string | null;
  } | null;
  readonly refused: readonly (readonly [ref: string, reason: string])[];
  readonly lines: readonly string[];
  readonly runs: readonly Run[];
  readonly registration: RegistrationWrite | null;
  /** A new register.ts was loaded to register: counted against the day's. */
  readonly registered: boolean;
}

/** The registration a push to the default branch writes with its update (null: `.githost/` removed). */
interface RegistrationWrite {
  readonly ref: string;
  readonly registration: Registration | null;
  /** register.ts's stripped code; null keeps the stored code (a config-only change). */
  readonly code: string | null;
}

/**
 * What a credential could do, kept for work that outlives the request it came with: a hook acts
 * within what its file was landed with.
 */
interface Carried {
  readonly kind: "signed-in" | "token" | "session" | "connector";
  /** A token's id, so what a leaked one landed can be found. */
  readonly id: string | null;
  /** A fine-grained token's permissions; null: the account's own reach. */
  readonly scopes: Readonly<Record<string, "read" | "write">> | null;
  /** It writes only some branches or paths. */
  readonly narrowed: boolean;
}

/** How the registered register.ts got onto the default branch. */
interface Landing {
  readonly by: Repo.Actor | null;
  readonly login: string | null;
  readonly chain: readonly Repo.AccountId[];
  /** Null: not recorded. */
  readonly carried: Carried | null;
  readonly ref: string;
  readonly old: string;
  readonly new: string;
  /** The pull request it merged through. */
  readonly pull: {
    readonly number: number;
    /** Its head as merged: its own commits, before a squash or a rebase rewrote them. */
    readonly head: string;
    readonly fork: boolean;
  } | null;
}

/** One stored run, as GET /push-hooks lists it. */
interface RunRow extends Run {
  readonly seq: number;
  readonly agent: string;
  readonly at: number;
}

/** How the registered register.ts landed, for its readers: names, never a credential. */
interface Landed {
  readonly by: string | null;
  readonly pull: number | null;
  readonly problem: string | null;
}

/**
 * GET /push-hooks: the registration (null: none), the day's registrations, and the newest runs, at
 * most `limit` + 1 (one more says there are more).
 */
interface Listing {
  readonly registration: Registration | null;
  /** Who answers for it: what its issue hooks act as. Null: not recorded. */
  readonly landed: Landed | null;
  readonly registering: Registering;
  readonly runs: readonly RunRow[];
  readonly limit: number;
}

export type {
  Carried,
  Landed,
  Landing,
  Listing,
  Registering,
  RegistrationWrite,
  RunRow,
  Start,
  Verdict,
};
export {
  BUILTIN,
  HOOKS_ADMIN_ONLY,
  HOST,
  MAX_GLOBS,
  MAX_MATCHERS,
  MAX_SPEC,
  MODULE,
  REGISTERING_PER_DAY,
  RUNS_MAX,
  RUNS_PER_PUSH,
  SKIP_OPTION,
};
