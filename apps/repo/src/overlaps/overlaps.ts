// The overlaps aspect's types (MECHANISMS.md §5, "Overlaps, redesigned"): which open branches change
// the same paths, each measured against its own base, read by an `overlaps` check run on each pull
// request. One row per open branch; nothing per path. Principals are account ids; the fronts name them.
import type * as Repo from "../repo/repo.ts";

/** The check run's name, GitHub's Checks: what an agent or a person reads on the pull request. */
const CHECK_NAME = "overlaps";
/** Paths one branch's row holds at most; past it the row is wide (its first CAP_PATHS kept). */
const CAP_PATHS = 500;
/** Other branches' rows one check step reads: a fixed page, whatever the number open. */
const PAGE = 100;
/** Overlapping branches one check names at most; past it the output says how many more. */
const LISTED = 20;
/** Shared paths the output names per overlapping branch. */
const PATHS_SHOWN = 5;
/** Overlapping branches a check's title names before "and N more". */
const TITLE_NAMES = 5;
/** Branches one sweep step re-measures: one engine call (overlap.rs MEASURE_PAIRS). */
const SWEEP_PAGE = 25;
/** Rows one read gives at most (GET /overlaps). */
const API_ROWS = 50;
/**
 * Open work, which a push and a hook's e.work are told of: a branch with an open pull request, or
 * pushed to this recently. A branch left behind still shows to whoever asks, and on the check.
 */
const OPEN_MS = 7 * 86_400_000;
/**
 * The files every agent works by: changed on the default branch, each agent with open work here hears
 * of it once (overlaps/watched). githost's own agent file is AGENTS.md; CLAUDE.md stays watched for the
 * repositories that still keep one, which their agents work by all the same.
 */
const WATCHED: readonly string[] = [
  "AGENTS.md",
  "CLAUDE.md",
  ".github/AGENTS.md",
  "CODEOWNERS",
];

/** One open branch's row: what it changes against its base, at its measured head. */
interface OverlapsRow {
  /** refs/heads/<branch>, or refs/pull/<n>/head for a pull request whose head isn't a branch here. */
  readonly ref: string;
  /** Its base branch, without refs/heads/: its pull request's base, else the default branch. */
  readonly baseRef: string;
  /** The head the paths were measured at. */
  readonly headOid: string;
  /** Sorted, at most CAP_PATHS. */
  readonly paths: readonly string[];
  /**
   * More than CAP_PATHS paths (only the first CAP_PATHS are compared), or no shared history with its
   * base, so its paths say nothing (`paths` empty).
   */
  readonly wide: "capped" | "unrelated" | null;
  /** The open pull request with this head, if any. */
  readonly pull: number | null;
  /** When its branch last moved. */
  readonly pushedAt: number;
  /** Who last moved it (a fork's head: its pull request's author); null when no account did. */
  readonly agentId: Repo.AccountId | null;
  /** That agent's person; null for a person. */
  readonly ownerId: Repo.AccountId | null;
  /** The pull requests its last check named, ascending, at most LISTED. */
  readonly listed: readonly number[];
}

/** One other open branch that changes some of the same paths. */
interface OverlapsFound {
  readonly ref: string;
  readonly pull: number | null;
  /** The shared paths, sorted, at most PATHS_SHOWN. */
  readonly paths: readonly string[];
  /** How many paths are shared in all. */
  readonly count: number;
}

/** One other branch's change to one path. */
interface OverlapsHit {
  readonly path: string;
  readonly ref: string;
  /** The branch's open pull request here, if it has one. */
  readonly pull: number | null;
  readonly agentId: Repo.AccountId | null;
  readonly ownerId: Repo.AccountId | null;
  readonly pushedAt: number;
}

/** `GET /overlaps?ref=|path=`: newest push first. */
interface OverlapsPage {
  readonly hits: readonly OverlapsHit[];
  /** There may be more than `hits`: past API_ROWS, or `older`. */
  readonly more: boolean;
  /** More branches are open than the PAGE most recently pushed, which are the ones compared. */
  readonly older: boolean;
}

/** One other branch and the paths it shares. */
interface OverlapsGroup {
  readonly ref: string;
  /** The branch's name, or null for refs/pull/<n>/head. */
  readonly branch: string | null;
  readonly pull: number | null;
  readonly agentId: Repo.AccountId | null;
  readonly ownerId: Repo.AccountId | null;
  readonly pushedAt: number;
  readonly paths: readonly string[];
}

/** `GET /overlaps?pull=` (the pull page's "Other branches changing these files"), and e.work. */
interface OverlapsGroups {
  readonly groups: readonly OverlapsGroup[];
  readonly more: boolean;
}

export type {
  OverlapsRow as Row,
  OverlapsFound as Found,
  OverlapsHit as Hit,
  OverlapsPage as Page,
  OverlapsGroup as Group,
  OverlapsGroups as Groups,
};
export {
  CHECK_NAME,
  CAP_PATHS,
  PAGE,
  LISTED,
  PATHS_SHOWN,
  TITLE_NAMES,
  SWEEP_PAGE,
  API_ROWS,
  OPEN_MS,
  WATCHED,
};
