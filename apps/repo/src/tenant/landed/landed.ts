// What landed, by what it was for (MECHANISMS.md "Home", item 6), for everyone's Home: each outcome of
// the last seven days with its landings in quarter hours, so a page counts from any moment, such as
// the reader's last visit, without walking events.

/** An outcome: the issue a pull request closes, else the pull request, else pushes to the default branch. */
type LandedKind = "issue" | "pull" | "push";

/** What one landing was for, as its repository says it. */
interface LandedOutcome {
  readonly kind: LandedKind;
  /** The issue's or the pull request's; 0 for pushes. */
  readonly number: number;
  /** The pull request that landed; null for a push. */
  readonly pull: number | null;
}

/** Landings by quarter hour, oldest first: when each quarter started, and how many. */
type Quarters = readonly (readonly [number, number])[];

interface LandedItem extends LandedOutcome {
  readonly repoId: number;
  /** The issue's or pull request's title as it stands; null for pushes. */
  readonly title: string | null;
  /** Whether that issue is open: work landed for it, and it isn't done. False for the others. */
  readonly open: boolean;
  readonly lastAt: number;
  readonly quarters: Quarters;
}

interface LandedAnswer {
  readonly asOf: number;
  /** The first quarter hour answered. */
  readonly from: number;
  /** The newest landing first, at most MAX_OUTCOMES. */
  readonly outcomes: readonly LandedItem[];
  /** There are more outcomes than that. */
  readonly more: boolean;
  /** Every landing the reader may see, in those seven days. */
  readonly total: Quarters;
  /** The total is short: more than MAX_REPOS had something land, or the days before these tables are still being counted. */
  readonly partial: boolean;
}

const QUARTER_MS = 900_000;
const DAY_MS = 24 * 3600_000;
/** What a read answers. */
const ANSWER_MS = 7 * DAY_MS;
/** What a row keeps after its last landing: the answer's days, and a zone's and a clean-up's slack. */
const KEEP_MS = 9 * DAY_MS;
const MAX_OUTCOMES = 20;
/** The newest outcomes one read looks through for MAX_OUTCOMES of the reader's. */
const MAX_SCAN = 40;
/** The repositories one read's total adds up. */
const MAX_REPOS = 50;

export type {
  LandedAnswer as Answer,
  LandedItem as Item,
  LandedKind as Kind,
  LandedOutcome as Outcome,
  Quarters,
};
export { ANSWER_MS, KEEP_MS, MAX_OUTCOMES, MAX_REPOS, MAX_SCAN, QUARTER_MS };
