// The listing aspect's contract (MECHANISMS.md §1, "Reading agents as a team"): one row per agent
// this Tenant is home to, copied from facts that arrive here anyway, and read a page at a time by
// GET /agents/listing, which the agents pages, GET /user/agents and GET /orgs/:org/agents read.

/** Most rows one page answers. */
const MAX_PAGE = 100;

/** An agent's run as its compact state says (auth's Session.Compact), until step 5's transitions. */
type ListingRunState =
  | "starting"
  | "running"
  | "asleep"
  | "stopping"
  | "ended"
  | "unheard"
  | "none";

interface ListingRun {
  readonly state: ListingRunState;
  readonly since: number | null;
  readonly session: string | null;
}

/** A stop that stands on it: when, whose login, and why in their words ('' when none). */
interface ListingStop {
  readonly at: number;
  readonly by: string;
  readonly why: string;
}

/** Its spend, in micro-dollars: budget null is unlimited. */
interface ListingSpend {
  readonly spent: number;
  readonly budget: number | null;
  readonly allotted: number;
  readonly exhaustedAt: number | null;
}

/** The model and effort chosen for it, and the most it may choose: null where nobody chose. */
interface ListingChoice {
  readonly model: string | null;
  readonly effort: string | null;
  readonly modelsAllowed: readonly string[] | null;
  readonly effortMax: string | null;
}

/** Its newest status here: its words, the issue they name, when. */
interface ListingStatus {
  readonly id: number;
  readonly text: string;
  readonly issue:
    | {
        readonly repo: string;
        readonly repoId: number;
        readonly number: number;
      }
    | { readonly repo: string; readonly repoId: number; readonly path: string }
    | null;
  readonly at: number;
}

/** One agent as its owner's listing keeps it. */
interface ListingRow {
  readonly accountId: number;
  /** Its name, without the owner. */
  readonly login: string;
  readonly name: string;
  readonly createdAt: number | null;
  /** Its creator path (@githost/lib/creator-path): the tree's order and its cursor. */
  readonly path: string;
  /** How many of the owner's agents are above it. */
  readonly depth: number;
  /** Who made it: a person, or one of the owner's agents; null when its chain isn't known. */
  readonly creatorId: number | null;
  /** The person its chain starts from (null until its chain arrives). */
  readonly headId: number | null;
  /** How many live agents it made. */
  readonly created: number;
  readonly revokedAt: number | null;
  readonly run: ListingRun;
  /** What its live session is on (`owner/name#12`), or null. */
  readonly goal: string | null;
  readonly stop: ListingStop | null;
  readonly spend: ListingSpend | null;
  readonly choice: ListingChoice;
  readonly status: ListingStatus | null;
  /** When its run, stop, spent budget, readiness or status last changed. */
  readonly changedAt: number;
  /** Suspended for a cause its owner can undo: a stop stands, or its budget is spent. */
  readonly readyForYou: boolean;
}

/** GET /agents/listing's question. */
interface ListingQuery {
  /** `tree`: path order; `changed`: newest change first. */
  readonly sort: "tree" | "changed";
  /** Those below this agent (by id or name), without it. Tree order only. */
  readonly below: number | string | null;
  /** Only those ready for their owner. Changed order only. */
  readonly ready: boolean;
  /** The previous page's `next`. */
  readonly after: string | null;
  readonly limit: number;
}

/** A row as GET /agents/listing answers it: its status only for a reader of the agent's statuses. */
interface ListingListed extends ListingRow {
  /** The reader doesn't read its statuses, so `status` null says nothing. */
  readonly statusWithheld: boolean;
  /** An organization's agent whose chain starts from a person who's no longer a member: stopped. */
  readonly creatorLeft: boolean;
}

/** GET /agents/listing's answer. */
interface ListingPage {
  readonly agents: readonly ListingListed[];
  /** The cursor for the next page; null: the last. */
  readonly next: string | null;
}

/** GET /agents/listing/rows's answer: the rows of the ids asked, in their order; one it holds no row of left out. */
interface ListingRows {
  readonly agents: readonly ListingListed[];
}

export { MAX_PAGE };
export type {
  ListingChoice as Choice,
  ListingListed as Listed,
  ListingPage as Page,
  ListingQuery as Query,
  ListingRow as Row,
  ListingRows as Rows,
  ListingRun as Run,
  ListingRunState as RunState,
  ListingSpend as Spend,
  ListingStatus as Status,
  ListingStop as Stop,
};
