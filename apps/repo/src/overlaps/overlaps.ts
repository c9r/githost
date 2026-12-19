// The overlaps aspect's types (MECHANISMS.md §5, "Overlaps, redesigned"): which open branches change
// the same paths, each measured against its own base, read by an `overlaps` check run on each pull
// request. One row per open branch; nothing per path.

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

export type { OverlapsRow as Row, OverlapsFound as Found };
export { CHECK_NAME, CAP_PATHS, PAGE, LISTED, PATHS_SHOWN, TITLE_NAMES };
