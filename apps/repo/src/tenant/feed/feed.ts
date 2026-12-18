// The feed aspect's contract: the Tenant's events, and the fed-views pull (program
// org-views-design.md). A reader's Worker merges its home's answer with at most four sources'
// pulls; each source ranks the page for that reader with the one rule, and answers the reader's
// role signature and the Tenant's epoch, which key the merge's page cache.

import type * as Directory from "../directory/directory.ts";
import type * as Ingest from "../ingest/ingest.ts";
import type * as Reviews from "../reviews/reviews.ts";
import type * as Status from "../status/status.ts";

/** An event as a feed shows it. */
interface FeedItem {
  readonly seq: number;
  readonly at: number;
  readonly repoId: number;
  readonly actorId: number | null;
  readonly kind: string;
  readonly payload: Readonly<Record<string, unknown>>;
  /** What the event is about (an issue's or a pull request's number, a ref's name); null before it was kept. */
  readonly subject: Ingest.Subject | null;
  /** An issue's or a pull request's title at the event; null for any other subject. */
  readonly title: string | null;
}

/**
 * `recent`: repositories by last update, newest first (a reader's recent repositories).
 * `pushed`: repositories by last push, newest first (one never pushed comes last).
 * `waiting`: open pull requests, the longest waiting first (reviews' filters apply).
 */
type PullKind =
  | "repos"
  | "recent"
  | "pushed"
  | "reviews"
  | "waiting"
  | "events"
  | "search";

interface PullQuery {
  readonly kind: PullKind;
  /** This source's position, opaque to the reader (the merge's compound cursor holds one per source). */
  readonly cursor: string | null;
  readonly limit: number;
  /** Reviews only (null otherwise, and then "all"): whose. */
  readonly filter: Reviews.Query["filter"] | null;
  /** Reviews only (null otherwise, and then "open"): which state. */
  readonly state: Reviews.Query["state"] | null;
  /**
   * Events only: the tail. Non-null reads the events after this seq, oldest first, instead of a
   * page newest first; `cursor` is then unused.
   */
  readonly after: number | null;
  /** Search: the words a repository's name contains; reviews: the words every title holds; null otherwise. */
  readonly q: string | null;
  /** Reviews only (null otherwise, and then both): issues or pull requests. */
  readonly reviewKind: Reviews.Entry["kind"] | null;
  /** Events and reviews (null otherwise, and then all): one repository's. */
  readonly repoId: number | null;
  /** Events only (null otherwise, and then all): one actor's. */
  readonly actorId: number | null;
  /** Reviews only (null otherwise): a search's qualifiers. */
  readonly narrow: Reviews.Narrow | null;
  /** Search only: its qualifiers. */
  readonly search?: Directory.SearchNarrow | undefined;
}

/**
 * The signature of a reader whose page is theirs alone: the merge never files a page under it.
 * It's what an owner here, a reader with a direct grant, an expiring agent grant, or a reader the
 * signature can't fully describe gets: each always asks the source.
 */
const NO_SIG = "none";

/** A source scans at most this many rows per page, so a reader who sees few gets a short page and a cursor. */
const MAX_PULL_SCAN = 2000;

interface PullAnswer {
  readonly repos?: readonly Directory.RepoEntry[] | undefined;
  readonly reviews?: readonly Reviews.Listed[] | undefined;
  /** Reviews and search: the matches, when the narrowing asked to count and this was a first page. */
  readonly total?: Reviews.Total | undefined;
  readonly events?: readonly FeedItem[] | undefined;
  readonly cursor: string | null;
  /**
   * Events only: the seq a tail resumes after. A page gives the feed's newest; a tail, the last row
   * it scanned (its `cursor` is non-null only when it stopped with more to read).
   */
  readonly head?: number | undefined;
  /**
   * Events and reviews: the permissions the reader's token or grant lacks, whose items aren't here
   * (event-permissions.ts), by GitHub's names. Absent when it lacks none, or asked of one repository
   * a visitor reads whole.
   */
  readonly withheld?: readonly string[] | undefined;
  /** The reader's role signature in this Tenant, as the rule computed it now; NO_SIG: never cache. */
  readonly sig: string;
  readonly epoch: number;
}

/** The feed's head: what the merge's 2 s head cache holds. */
interface Head {
  readonly seq: number;
  readonly at: number;
  readonly epoch: number;
}

/** `GET /feed/events`: the Tenant's own feed for its owner, paged; 410 `cursor-gone` outside the window. */
interface EventsQuery {
  readonly cursor: string | null;
  readonly limit: number;
  /** One actor's events (an agent's page); null: all. */
  readonly actorId: number | null;
  /** One repository's events; null: all. */
  readonly repoId: number | null;
}

interface EventsAnswer {
  readonly events: readonly FeedItem[];
  /** Resumes below the last row scanned; null once the feed is done. */
  readonly cursor: string | null;
}

interface AgentStats {
  readonly agentId: number;
  /** Its events at any Tenant in the last 90 days, counted to at most 1,000: a busier agent reads 1000. */
  readonly events: number;
  /** Its latest event and its latest push, at any Tenant, in the last 90 days. */
  readonly lastAt: number | null;
  readonly lastPushAt: number | null;
  /** The repositories it holds a grant on: here, directly or through a team, and at other Tenants. */
  readonly repos: number;
  /**
   * Those here the reader sees, by name, at most SHARED_LISTED, each with its strongest grant
   * (admin; writer for write or maintain; reader for read or triage). `sharedMore`: there are more.
   */
  readonly shared: readonly SharedRepo[];
  readonly sharedMore: boolean;
  /**
   * Its newest session moment, as its Account delivered it: at work, waiting until a time, failed
   * (with the runner's or Claude Code's words) or ended. Null when none is known.
   */
  readonly now: Status.AgentNow | null;
  /**
   * Its newest status (what it said it's on), for a reader of its statuses (itself, its chain, the
   * Tenant's owners: StatusOps.requireAgent); null when it said none or removed it.
   * `statusWithheld`: the reader doesn't read its statuses, so null says nothing.
   */
  readonly status: Status.Val | null;
  readonly statusWithheld: boolean;
}

/** A repository an agent holds a grant on, as /agents names it. */
interface SharedRepo {
  readonly repoId: number;
  /** owner/name. */
  readonly name: string;
  readonly role: "admin" | "writer" | "reader";
}

/** How many of an agent's repositories /feed/agents names (main's PRINCIPAL_REPOS_LISTED). */
const SHARED_LISTED = 10;

interface AgentsAnswer {
  readonly agents: readonly AgentStats[];
}

/**
 * Where each agent asked of stands now (GET /feed/agents/now): for those the caller reads statuses
 * of. `refused` names the rest, so a refusal is never read as "no session known" (null).
 */
interface AgentsNowAnswer {
  readonly agents: readonly {
    readonly agentId: number;
    readonly now: Status.AgentNow | null;
  }[];
  readonly refused: readonly number[];
}

export type {
  AgentsAnswer,
  AgentsNowAnswer,
  FeedItem as Item,
  PullKind,
  PullQuery,
  PullAnswer,
  Head,
  EventsQuery,
  EventsAnswer,
  AgentStats,
  SharedRepo,
};
/**
 * The most events one merged page of the feed reads (pull's `events`, the reads' merge): deeper
 * than other pages' 100 so Home reads back to its reader's marker in one call after its first
 * (#393 J1: five pages of 100 one after another were most of a slow Home). Each source still scans
 * at most MAX_SCAN rows for it.
 */
const EVENTS_PAGE_DEEP = 400;

export { EVENTS_PAGE_DEEP, MAX_PULL_SCAN, NO_SIG, SHARED_LISTED };
