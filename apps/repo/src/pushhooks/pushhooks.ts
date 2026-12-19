// Push hooks in Repo (program projects/platform/notebooks/hooks-port.md): a repository's
// `.githost/register.ts` registers hooks that run in the hooks leaf (apps/hooks) and can refuse a
// ref update. Named `pushhooks` apart from webhooks. The registration and its runs are this
// aspect's tables (migrations/pushhooks); the shapes the hooks leaf, the engine and repo share are
// @githost/hooks/types, main's own.
//
// Where it runs: RepoDomain's push start hands RepoService the registration (`Start`); RepoService
// calls the leaf between the engine's answer and commit (≤ 1 register and 1 judge call), and
// commit applies the verdict (`Verdict`) in its one transaction, with no call.
import type {
  Every,
  ModsPermissions,
  Registration,
  Run,
} from "@githost/hooks/types";
import type * as Acts from "../acts/acts.ts";

/** Matchers, and globs per matcher, at most (crates/engine pushhooks.rs MATCHERS, GLOBS). */
const MAX_MATCHERS = 64;
const MAX_GLOBS = 32;
/** The matchers' JSON, at most (a registration past it is refused when pushed). */
const MAX_SPEC = 4096;
/** The push option an admin skips the program's hooks with. */
const SKIP_OPTION = "githost.hooks";
const MODULE = "register.ts";
/** githost itself, for its own refusals (who may change the hooks). */
const HOST = "githost";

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

/** Notices and comments one hook may make about one event, or about one commit's builds, at most. */
const EFFECTS_PER_CAUSE = 50;
/**
 * Agents one hook may ask to look now in an hour here, which wakes one that's asleep; past them they
 * hear it at their next pause. As many as it may start.
 */
const WAKES_PER_HOUR = 10;
/** Those of every hook's that are commits (comments on issue files), at most. */
const COMMITS_PER_CAUSE = 10;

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

/** How the registered register.ts got onto the default branch. */
interface Landing {
  /** The act that landed it: who answers for its hooks. */
  readonly act: Acts.Def;
  readonly ref: string;
  readonly old: string;
  readonly new: string;
  /** The pull request it merged through, by number. */
  readonly pull: number | null;
}

/** One stored run, as GET /push-hooks lists it. */
interface RunRow extends Run {
  readonly seq: number;
  readonly agent: string;
  readonly at: number;
}

/** What's scheduled, for GET /push-hooks: each schedule hook, when it's next due, and its last run. */
interface Scheduled {
  readonly hook: string;
  readonly every: Every;
  readonly at: string;
  readonly next: number;
  readonly last: {
    readonly due: number;
    readonly run: number;
    readonly at: number;
    readonly outcome: string;
  } | null;
}

/** How the registered register.ts landed, for its readers: names, never a credential. */
interface Landed {
  readonly by: string | null;
  readonly pull: number | null;
  /** Why the credential it landed with starts no agent; null: it could, or no hook here starts one. */
  readonly startProblem: string | null;
}

/**
 * GET /push-hooks: the registration (null: none), the day's registrations, and the newest runs, at
 * most `limit` + 1 (one more says there are more).
 */
interface Listing {
  readonly registration: Registration | null;
  /** What its mods may do, as the repository's own bot: what it declares, or the default. Null: none registered. */
  readonly permissions: ModsPermissions | null;
  /** Who landed it, and so answers for it. Null: not recorded. */
  readonly landed: Landed | null;
  readonly registering: Registering;
  /** Its schedule hooks: when each is next due, and its last run. */
  readonly schedules: readonly Scheduled[];
  readonly runs: readonly RunRow[];
  readonly limit: number;
}

export type {
  Landed,
  Landing,
  Listing,
  Registering,
  RegistrationWrite,
  RunRow,
  Scheduled,
  Start,
  Verdict,
};
export {
  COMMITS_PER_CAUSE,
  EFFECTS_PER_CAUSE,
  WAKES_PER_HOUR,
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
