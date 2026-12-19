import type { AgentSize } from "@githost/lib/agent-size";
import type { MachineState } from "@githost/lib/machine-state";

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

/** Most incidents one answer names, the ones with most agents first. */
const MAX_INCIDENTS = 20;

/**
 * What stopped an agent that nobody chose: auth's cause (session/ending.ts), the one thing that would
 * put it right (`account:<id>` or `runner:<id>`), since when, and when it ends by itself if that's known.
 */
interface ListingIncident {
  readonly cause: string;
  readonly about: string;
  readonly since: number;
  readonly until: number | null;
}

/** GET /agents/incidents's answer: every agent stopped by one cause about one thing is one of them. */
interface ListingIncidents {
  readonly incidents: readonly (ListingIncident & {
    readonly agents: number;
    /** The login of the account it's about; null for a machine, or an account this Tenant lacks. */
    readonly login: string | null;
  })[];
  /** All of them, those past MAX_INCIDENTS included, and the agents they stopped. */
  readonly total: { readonly incidents: number; readonly agents: number };
  /** Agents this Tenant held before its listing are still being filled in: the counts are short. */
  readonly filling: boolean;
}

/** GET /agents/spend's answer, in micro-dollars. */
interface ListingSpending {
  /** The team's spend in each of the reader's days asked. */
  readonly days: readonly number[];
  /** The team's spend in the hour to now: its pace. */
  readonly lastHour: number;
  /** What's left of the budgets its agents hold; null when none holds one. */
  readonly left: number | null;
  /** Agents made by a person with no budget of their own. */
  readonly unlimited: number;
  /** When counting began; null before anything was heard. */
  readonly since: number | null;
  readonly leads: readonly {
    readonly accountId: number;
    readonly login: string;
    readonly days: readonly number[];
    readonly left: number | null;
  }[];
  readonly filling: boolean;
}

/** GET /agents/home's answer: both of Home's totals, in one call. */
interface ListingHome {
  readonly incidents: ListingIncidents;
  readonly spend: ListingSpending;
}

/** Its spend, in micro-dollars: budget null is unlimited. */
interface ListingSpend {
  readonly spent: number;
  readonly budget: number | null;
  readonly allotted: number;
  readonly exhaustedAt: number | null;
  /** What it spent itself, wherever charged, as a running total; null before its Account said. */
  readonly own?: number | null;
  /** When that total began. */
  readonly ownSince?: number | null;
}

/** The model and effort chosen for it, and the most it may choose: null where nobody chose. */
interface ListingChoice {
  readonly model: string | null;
  readonly effort: string | null;
  readonly modelsAllowed: readonly string[] | null;
  readonly effortMax: string | null;
}

/** Where its goal stands: `idle` is unmet with nothing pending; `done` and `cleared`, it has none now. */
type ListingGoalState = "working" | "says_done" | "idle" | "done" | "cleared";

interface ListingEvidence {
  readonly kind: "pull_request" | "check_run" | "deployment" | "comment";
  readonly ref: string;
}

/** The agent's word that it's done, not called yet. */
interface ListingGoalClaim {
  readonly at: number;
  readonly evidence: readonly ListingEvidence[];
}

/** The last call on its goal: the reason's first line. */
interface ListingGoalCall {
  readonly verdict: "done" | "not_yet";
  readonly by: number;
  readonly at: number;
  readonly reason: string;
  readonly evidence: readonly ListingEvidence[];
}

/** The goal it was last set (account/goal). */
interface ListingGoal {
  readonly state: ListingGoalState;
  readonly sentence: string;
  readonly setBy: number;
  readonly setAt: number;
  readonly claim: ListingGoalClaim | null;
  readonly lastCall: ListingGoalCall | null;
  /**
   * The goal's version at its Account, which a call names so it never answers a goal set since; null
   * where the row was told before facts carried it, until the goal next changes.
   */
  readonly version: number | null;
}

/**
 * Its machine (program#394: a codespace, in GitHub's terms; account/machine): the container githost
 * runs it in, which only an agent that has run in githost's own container has.
 */
interface ListingMachine {
  /** Its container's size, as its last start left it. */
  readonly size: AgentSize;
  /** Its state as last told (a transition's, never asked for); null before any was. */
  readonly state: MachineState | null;
  /** When that state began, ms. */
  readonly since: number | null;
  /** The idle timeout githostd runs it with, in minutes: 0 never shuts for idleness; null: not said. */
  readonly idleMinutes: number | null;
  /** The repository its last start in a container was for; null: a goal in words. */
  readonly repoId: number | null;
  /** Whose Claude login it runs on (Remote Control): only they may open it. Null: nobody's. */
  readonly loginOf: number | null;
}

/** Its machine as a reader sees it: whose login it runs on said only as whether they may open it. */
interface ListingMachineListed extends Omit<ListingMachine, "loginOf"> {
  /** It runs on no one's Claude login, or on the reader's: the agent's Account still decides. */
  readonly mayOpen: boolean;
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
  /** When it retired: status order alone lists those, with their last words. Null for a live one. */
  readonly retiredAt: number | null;
  readonly run: ListingRun;
  /** What its live session is on (`owner/name#12`), or null. */
  readonly goal: string | null;
  /** The goal it was set, with its claim and last call; null when none ever was. */
  readonly held: ListingGoal | null;
  readonly stop: ListingStop | null;
  /** What stopped it that nobody chose, counted or not (a stop may stand on it as well). */
  readonly incident: ListingIncident | null;
  readonly spend: ListingSpend | null;
  readonly choice: ListingChoice;
  /** Its machine; null while it has none. */
  readonly machine: ListingMachine | null;
  readonly status: ListingStatus | null;
  /** When its run, stop, spent budget, goal or readiness last changed. */
  readonly changedAt: number;
  /** When it last spoke: its newest status's time, or when it was made while it has none. */
  readonly saidAt: number;
  /** Suspended for a cause its owner can undo: a stop stands, or its budget is spent. */
  readonly readyForYou: boolean;
}

/** GET /agents/listing's question. */
interface ListingQuery {
  /**
   * `tree`: path order; `changed`: newest change first; `status`: the live ones, and the
   * retired that said something, the one that spoke last first; `incident`: those one incident counts;
   * `machine`: those with a machine, by id (a person's codespaces).
   */
  readonly sort: "tree" | "changed" | "status" | "incident" | "machine";
  /** The incident whose agents these are: `incident` order only, and required there. */
  readonly incident: Pick<ListingIncident, "cause" | "about"> | null;
  /** Those below this agent (by id or name), without it. Tree order only. */
  readonly below: number | string | null;
  /** Only those ready for their owner. Changed order only. */
  readonly ready: boolean;
  /** The live ones this agent (by id or name) made itself. Status order only. */
  readonly creator: number | string | null;
  /** Only machines last started for this repository, by id. Machine order only. */
  readonly repo: number | null;
  /** The previous page's `next`. */
  readonly after: string | null;
  readonly limit: number;
}

/** A row as GET /agents/listing answers it: its status and held goal only for a reader of the agent's. */
interface ListingListed extends Omit<ListingRow, "machine"> {
  /** Its machine, its repository null for one who doesn't read the agent's statuses. */
  readonly machine: ListingMachineListed | null;
  /** The reader doesn't read its statuses or its goal, so `status` and `held` null say nothing. */
  readonly statusWithheld: boolean;
  /** It's on something the reader may not know of, so `goal` null doesn't mean it's on nothing. */
  readonly goalWithheld: boolean;
  /** An organization's agent whose chain starts from a person who's no longer a member: stopped. */
  readonly creatorLeft: boolean;
  /**
   * Whether the reader may call its goal done or not yet now, as auth's GoalOps.mayCall judges it from
   * the chain: over whoever set it, and over a call that still stands. False with no `held`.
   */
  readonly mayCall: boolean;
}

/** GET /agents/listing's answer. */
interface ListingPage {
  readonly agents: readonly ListingListed[];
  /** The cursor for the next page; null: the last. */
  readonly next: string | null;
  /** With `creator`, how many live agents it made, on every page; null otherwise. */
  readonly total: number | null;
}

/** GET /agents/listing/rows's answer: the rows of the ids asked, in their order; one it holds no row of left out. */
interface ListingRows {
  readonly agents: readonly ListingListed[];
}

export { MAX_INCIDENTS, MAX_PAGE };
export type {
  ListingChoice as Choice,
  ListingIncident as Incident,
  ListingIncidents as Incidents,
  ListingEvidence as Evidence,
  ListingGoal as Goal,
  ListingGoalCall as GoalCall,
  ListingGoalClaim as GoalClaim,
  ListingGoalState as GoalState,
  ListingListed as Listed,
  ListingMachine as Machine,
  ListingMachineListed as MachineListed,
  ListingPage as Page,
  ListingQuery as Query,
  ListingRow as Row,
  ListingRows as Rows,
  ListingRun as Run,
  ListingRunState as RunState,
  ListingSpend as Spend,
  ListingHome as Home,
  ListingSpending as Spending,
  ListingStatus as Status,
  ListingStop as Stop,
};
