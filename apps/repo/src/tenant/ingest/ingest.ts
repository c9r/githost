// The ingest aspect's contract: the ordered streams a Tenant is delivered (program
// projects/architecture/events.md, step 2). A sender (a Repo, or an Account) posts its events in
// seq order with `POST /replication/deliver`. The Tenant applies a batch in one transaction and
// answers how far it has applied, or where to resend from when the batch doesn't follow on. The
// sender's retention never prunes an event the Tenant hasn't acked.

import type * as Audit from "@githost/lib/audit";
import type { Excerpt } from "../../events/excerpt.ts";
import type { Unread } from "../../replication/replication.ts";
import type * as DefaultChecks from "../../default-checks/default-checks.ts";
import type * as Directory from "../directory/directory.ts";
import type * as Listing from "../listing/listing.ts";
import type * as Reach from "../reach/reach.ts";
import type * as Reviews from "../reviews/reviews.ts";
import type * as Usage from "../usage/usage.ts";
import type * as WikiText from "../wiki-text/wiki-text.ts";

/** Whose stream: a repository's, or an account's (a person, an org, or an agent the owner owns). */
type StreamKind = "repo" | "account";

interface StreamRef {
  readonly kind: StreamKind;
  /** The repository's or the account's id. */
  readonly id: number;
  /**
   * A repository's transfer generation: a newer one restarts the stream here at seq 1, and an older
   * one is answered 410 `stream-superseded`. Absent for an account's stream (0).
   */
  readonly epoch?: number | undefined;
}

/** Every event's envelope: its place in its stream, and when it happened (ms). */
interface StreamEventBase {
  readonly seq: number;
  readonly at: number;
}

// Account's facts (design/account.md and system-design.md's stream: created, renamed, profile,
// deleted, plan, revoked, retired, grant; keyed by id).

interface AccountCreatedEvent extends StreamEventBase {
  readonly type: "account/created";
  readonly accountId: number;
  readonly login: string;
  readonly kind: Directory.AccountKind;
  /** An agent's owner (a person or an org); null for a person or an org. */
  readonly ownerId: number | null;
  readonly name: string;
}

interface AccountRenamedEvent extends StreamEventBase {
  readonly type: "account/renamed";
  readonly accountId: number;
  readonly login: string;
}

interface AccountProfileEvent extends StreamEventBase {
  readonly type: "account/profile";
  readonly accountId: number;
  readonly name: string;
}

interface AccountDeletedEvent extends StreamEventBase {
  readonly type: "account/deleted";
  readonly accountId: number;
}

/** The payer's plan limits. Account delivers it synchronously, so a change is in force when its request returns. */
interface AccountPlanEvent extends StreamEventBase {
  readonly type: "account/plan";
  readonly accountId: number;
  readonly limits: Usage.Limits;
}

/**
 * The most repositories the account may own on this instance, whatever its plan
 * (docs/using/limits.md): the default, or what a site administrator raised it to. Account sends it
 * when a raise changes it; a Tenant that never had one holds UsageOps.MAX_REPOSITORIES.
 */
interface AccountCapsEvent extends StreamEventBase {
  readonly type: "account/caps";
  readonly accountId: number;
  readonly repositories: number;
}

/** An agent's credentials revoked. Applied as a no-op (a restore gives back what it held), never refused. */
interface AccountRevokedEvent extends StreamEventBase {
  readonly type: "account/revoked";
  readonly accountId: number;
}

/**
 * An agent retired (retire's hand-back follows). Its home's members, teams and lists of agents at work
 * lose it, no list names it as its maker's, and its home tells the other organizations it's in; never
 * refused.
 */
interface AccountRetiredEvent extends StreamEventBase {
  readonly type: "account/retired";
  readonly accountId: number;
}

/**
 * An agent's grant, whole, with its version (system-design.md, claims): delivered to the agent's
 * home Tenant at the agent's construction (version 0) and on the same call as every change. Every
 * narrowing (a grant narrowed or revoked, an agent token revoked, the agent stopped) bumps the
 * version, so a seal with an older one is refused on the next request (401 grant-stale).
 */
interface AccountGrantEvent extends StreamEventBase {
  readonly type: "account/grant";
  /** The agent. */
  readonly accountId: number;
  readonly version: number;
  /**
   * The limit its owner set; null: unrestricted. "unreadable" when the event's grant is off its
   * shape or past a cap: its version is still kept, so the agent is refused (no-grant) rather than
   * left with the older, wider grant (fail closed).
   */
  readonly grant: Reach.AgentGrant | null | "unreadable";
  /** The agent's stop, while one stands (auth's src/stop/). One off its shape makes the grant unreadable. */
  readonly stopped: Reach.AgentStop | null;
}

/**
 * An agent's chain, as auth's tree has it (its creator first, up to its person): at creation, and
 * whenever a creator's retirement moves it up. Its home keeps it, so who may read the agent's pages
 * (and how its chain caps the roles they show) is the home's own record, never a caller's word.
 * "unreadable" when it's off its shape or past Reach.MAX_CHAIN: kept as no chain, so only the agent
 * and the home's owners read (fail closed).
 */
interface AccountChainEvent extends StreamEventBase {
  readonly type: "account/chain";
  /** The agent. */
  readonly accountId: number;
  readonly chain: readonly number[] | "unreadable";
}

/** What happened to an agent's session that its supervisors need to know, at its Account (auth's session-ops.ts). */
type SessionMoment =
  /** Its first running move. */
  | "started"
  /** Running again after waiting, or after a refused wake: back at work. */
  | "resumed"
  /** Asleep until `until`, when githost wakes it itself (a usage limit); again, with a new `until`, if it still holds. */
  | "waiting"
  /** It can't go on by itself: its last turn failed for good, its runner refused to wake it, or its start failed. */
  | "failed"
  /**
   * Its runner said a new Remote Control link: it runs under Remote Control, so the person whose
   * Claude login it is can talk to it live from the Claude app. Never the link itself (session-ops.ts).
   */
  | "remote-control"
  | "ended";

/** Why, in a fixed word: never free text (that's `detail`). */
type SessionWhy =
  /** waiting */
  | "limit"
  /** failed: a turn the API refused for good; the runner wouldn't wake it; the start's job failed. */
  | "turn"
  | "wake-refused"
  | "start"
  /** ended: someone asked; retired; revoked; a renew's old session; a stop not confirmed, an end the runner reported unasked, or an overdue one; its budget. */
  | "stopped"
  | "retired"
  | "revoked"
  | "renewed"
  | "runner-lost"
  | "budget";

const SESSION_MOMENTS: readonly SessionMoment[] = [
  "started",
  "resumed",
  "waiting",
  "failed",
  "remote-control",
  "ended",
];
const SESSION_WHYS: readonly SessionWhy[] = [
  "limit",
  "turn",
  "wake-refused",
  "start",
  "stopped",
  "retired",
  "revoked",
  "renewed",
  "runner-lost",
  "budget",
];
/** `detail`'s most characters. */
const MAX_SESSION_DETAIL = 200;

/**
 * A moment of an agent's session, delivered to its home Tenant: the timeline lists it, and every
 * status says from it whether the session it was said in is live, waiting or ended.
 */
interface AccountSessionEvent extends StreamEventBase {
  readonly type: "account/session";
  /** The agent. */
  readonly accountId: number;
  /** The session's id, as the Account mints them. */
  readonly session: string;
  readonly moment: SessionMoment;
  /** Null for started and resumed, and where no word fits. */
  readonly why: SessionWhy | null;
  /** When it carries on by itself (ms): `waiting` only, null otherwise. */
  readonly until: number | null;
  /** The runner's own words, as it said them ("Claude's API refused the turn (400)"), at most MAX_SESSION_DETAIL; null when none. */
  readonly detail: string | null;
  /** Who stopped or retired it, by account id: an ended moment's, when someone did. Null otherwise. */
  readonly by: number | null;
}

/**
 * An agent's run as its compact state says, recorded where that state changes (auth's recompact),
 * and what its live session is on: the listing row's run (MECHANISMS.md §1). A bridge: step 5's run
 * transitions on account/session replace it.
 */
interface AccountRunEvent extends StreamEventBase {
  readonly type: "account/run";
  /** The agent. */
  readonly accountId: number;
  readonly state: Listing.RunState;
  readonly since: number | null;
  readonly session: string | null;
  /** What its live session is on (`owner/name#12`, `owner/name:path`), or null. */
  readonly goal: string | null;
  /** What stopped it that nobody chose, or null. */
  readonly stopped: AgentStopped | null;
}

/** What stopped an agent that nobody chose: auth decides it (session/ending.ts's causes). */
interface AgentStopped {
  readonly cause: string;
  /** The one thing that would put it right: an account (an agent or its owner), or a machine. */
  readonly about: { readonly kind: "account" | "runner"; readonly id: string };
  readonly since: number;
  /** When githost starts it again by itself, when that's known. */
  readonly until: number | null;
}

/**
 * An agent's spend (micro-dollars): on every budget crossing at once (spent, funded, set), and spend
 * alone at most every 5 minutes, its last included (auth's budget aspect). The listing row's spend.
 */
interface AccountSpendEvent extends StreamEventBase {
  readonly type: "account/spend";
  /** The agent. */
  readonly accountId: number;
  readonly spent: number;
  /** Null: no budget of its own (unlimited). */
  readonly budget: number | null;
  readonly allotted: number;
  readonly exhaustedAt: number | null;
  /**
   * What the agent itself spent, wherever charged, as a running total from when auth began keeping
   * it; null (or absent) from an Account that told before it did.
   */
  readonly own?: number | null;
  /** When that total began; null: nothing spent since. */
  readonly ownSince?: number | null;
}

/**
 * The model and effort chosen for an agent and the most it may choose (auth, where either changes):
 * null where nobody chose. The listing row's copy; its own Account decides.
 */
interface AccountModelEvent extends StreamEventBase {
  readonly type: "account/model";
  /** The agent. */
  readonly accountId: number;
  readonly model: string | null;
  readonly effort: string | null;
  readonly modelsAllowed: readonly string[] | null;
  readonly effortMax: string | null;
}

/**
 * The goal an agent has, as it stands: told where it's set, claimed, called, or goes idle or back to
 * work (auth's goal aspect). The listing row's copy; its own Account decides.
 */
interface AccountGoalEvent extends StreamEventBase {
  readonly type: "account/goal";
  /** The agent. */
  readonly accountId: number;
  readonly state: Listing.GoalState;
  readonly sentence: string;
  readonly setBy: number;
  readonly setAt: number;
  readonly claim: Listing.GoalClaim | null;
  readonly lastCall: Listing.GoalCall | null;
  /** The goal's version; null in a fact told before it was carried. */
  readonly version: number | null;
}

/**
 * An agent's machine (program#394: its codespace), as its Account keeps it, told where any of it changes:
 * a start's size and repository, whose Claude login it runs on, and each transition githostd reports
 * (MECHANISMS.md §8). Null: it has no machine. The listing row's copy; its own Account decides.
 */
interface AccountMachineEvent extends StreamEventBase {
  readonly type: "account/machine";
  /** The agent. */
  readonly accountId: number;
  readonly machine: Listing.Machine | null;
}

type AccountEvent =
  | AccountMachineEvent
  | AccountGoalEvent
  | AccountModelEvent
  | AccountRunEvent
  | AccountSpendEvent
  | AccountSessionEvent
  | AccountChainEvent
  | AccountCreatedEvent
  | AccountRenamedEvent
  | AccountProfileEvent
  | AccountDeletedEvent
  | AccountPlanEvent
  | AccountCapsEvent
  | AccountRevokedEvent
  | AccountRetiredEvent
  | AccountGrantEvent;

// A repository's facts (plat-actors' Repo stream; the types Tenant applies).

interface RepoCreatedEvent extends StreamEventBase {
  readonly type: "repo/created";
  readonly repoId: number;
  readonly name: string;
  readonly ownerId: number;
  readonly visibility: Directory.Visibility;
  /**
   * When the repository was created, where it isn't the event's own time: a restore re-lists it as
   * itself (its first createdAt), not as a new repository. Absent: the event's `at`.
   */
  readonly createdAt?: number | undefined;
}

/**
 * An owner's agent made the repository: it and its chain's agents become the repository's admins.
 * Sent once, right behind its `repo/created`, in the transaction that makes the repository; never
 * with a restore's or a transfer's, so a role taken away since doesn't come back.
 */
interface RepoMadeEvent extends StreamEventBase {
  readonly type: "repo/made";
  readonly repoId: number;
  /** The agent that made it, then its chain, creator first, up to the person: at most 1 + MAX_CHAIN. */
  readonly makers: readonly number[];
  /** The act that made it, for the audit log's entries of the roles it gives here. */
  readonly cause: Audit.Cause | null;
}

/**
 * The repository was deleted and is in its restore window: it leaves the listing, while its
 * collaborators, team grants, invitations, reviews and feed stay for a restore (`repo/created`
 * re-lists it). `repo/removed` follows at the purge and takes the rest.
 */
interface RepoDeletedEvent extends StreamEventBase {
  readonly type: "repo/deleted";
  readonly repoId: number;
}

interface RepoRenamedEvent extends StreamEventBase {
  readonly type: "repo/renamed";
  readonly repoId: number;
  readonly name: string;
}

interface RepoVisibilityEvent extends StreamEventBase {
  readonly type: "repo/visibility";
  readonly repoId: number;
  readonly visibility: Directory.Visibility;
}

/**
 * Repo's facts about a repository, as they stand after a change: sent with repo/created, after an
 * edit, and after a push. Each replaces the last.
 */
interface RepoFactsEvent extends StreamEventBase {
  readonly type: "repo/facts";
  readonly repoId: number;
  readonly description: string | null;
  readonly defaultBranch: string | null;
  readonly parentId: number | null;
  readonly updatedAt: number;
  /** The last push to any ref; null before the first. */
  readonly pushedAt: number | null;
  /** The latest push to a ref that isn't a review ref; null before the first. */
  readonly lastPush: Directory.LastPush | null;
  /** How many refs, leaving out review refs (refs/reviews/*). */
  readonly refs: number;
  /** How many pull requests are open. */
  readonly openPulls: number;
  /**
   * Whether it's archived: its pull requests and issues leave the review lists that span
   * repositories (readReviews' default). Absent from an event recorded before Repo sent it: the
   * row keeps what it had.
   */
  readonly archived?: boolean;
  /**
   * Whether what agents say about it is for everyone who can read it (Repo.Settings): another
   * repository shows a status that names this one only then. Absent as `archived` is.
   */
  readonly publicStatuses?: boolean;
}

/** Whether the default branch passes its checks, as it stands after a change. Each replaces the last. */
interface RepoChecksEvent extends StreamEventBase {
  readonly type: "repo/checks";
  readonly repoId: number;
  readonly checks: DefaultChecks.Val;
}

/**
 * One of the repository's labels as it stands after a change: created, edited (renamed or
 * recolored), deleted or restored. One event per label, never one per entry carrying it.
 */
interface RepoLabelEvent extends StreamEventBase {
  readonly type: "repo/label";
  readonly repoId: number;
  readonly label: Reviews.Label;
}

/** The repository left this Tenant (deleted, or transferred to another owner, whose Tenant gets `repo/created`). */
interface RepoRemovedEvent extends StreamEventBase {
  readonly type: "repo/removed";
  readonly repoId: number;
  readonly why: "repository-purged" | "repository-transferred";
  /** The act that did it, for the audit log's entries of the access it ends here. */
  readonly cause: Audit.Cause | null;
}

/**
 * A push took back tags of the repository (deleted, or forced elsewhere) that have no event of their
 * own, since a push of many tags records none: the feed's earlier events about its tags leave out
 * their ids for a reader who can't write there.
 */
interface RepoTagsReplacedEvent extends StreamEventBase {
  readonly type: "repo/tags-replaced";
  readonly repoId: number;
}

/** Something that happened in a repository, for the feed: its kind and payload are the Repo's. */
interface FeedEvent extends StreamEventBase {
  readonly type: "feed/event";
  readonly repoId: number;
  readonly actorId: number | null;
  /**
   * The acting agent's home (its owner's Tenant, from Repo's actor): its activity is copied there.
   * Null for a person, and for an event with no actor.
   */
  readonly actorHome: number | null;
  readonly kind: string;
  readonly payload: Readonly<Record<string, unknown>>;
  /** Accounts the event names directly (mentioned, assigned, requested), for notify. */
  readonly involved: readonly number[];
  /** What the event is about; null from a Repo that didn't send it. */
  readonly subject: FeedSubject | null;
  /** An issue's or a pull request's title at the event; null otherwise. */
  readonly title: string | null;
}

/** A feed event's subject: its kind (issue, pull, ref, run…) and its id within the repository. */
interface FeedSubject {
  readonly kind: string;
  readonly id: string;
}

/**
 * A comment's or review's opening words as they stand, after an edit, a delete (then empty) or a
 * restore: they replace those on the feed row that posted it, here and in its author's activity.
 */
interface FeedRewordedEvent extends StreamEventBase {
  readonly type: "feed/reworded";
  readonly repoId: number;
  readonly subject: FeedSubject;
  readonly authorId: number;
  /** The authoring agent's home, where its activity is copied; null for a person. */
  readonly authorHome: number | null;
  readonly excerpt: Excerpt;
}

interface ReviewUpsertEvent extends StreamEventBase {
  readonly type: "review/upsert";
  readonly entry: Reviews.Entry;
  /** Who this event adds to the entry's mentioned and commenters. */
  readonly added: Reviews.PeopleAdded;
  /**
   * What search finds words in besides the title: the body, then the comments, oldest first, at
   * most SEARCH_TEXT characters. Absent from an older sender: the title alone is indexed.
   */
  readonly text?: string;
}

/** The characters of an issue's or pull request's body and comments the Tenant's search indexes. */
const SEARCH_TEXT = 16_000;

interface ReviewRemovedEvent extends StreamEventBase {
  readonly type: "review/removed";
  readonly repoId: number;
  readonly number: number;
}

type RepoEvent =
  | RepoCreatedEvent
  | RepoMadeEvent
  | RepoRenamedEvent
  | RepoVisibilityEvent
  | RepoFactsEvent
  | RepoChecksEvent
  | RepoLabelEvent
  | RepoDeletedEvent
  | RepoRemovedEvent
  | RepoTagsReplacedEvent
  | FeedEvent
  | FeedRewordedEvent
  | ReviewUpsertEvent
  | ReviewRemovedEvent
  | WikiPageEvent
  | WikiPageRemovedEvent;

/**
 * One page of the repository's wiki as it stands (program#442): what searches across wikis find. The
 * wiki hands its changed pages to its repository, which streams them, so they're in order with the
 * repository's visibility, transfer and removal. `text` is at most SEARCH_TEXT characters.
 */
interface WikiPageEvent extends StreamEventBase, WikiText.Page {
  readonly type: "wiki/page";
}

/** A page of the repository's wiki that's gone, or moved to another file. */
interface WikiPageRemovedEvent extends StreamEventBase {
  readonly type: "wiki/page-removed";
  readonly repoId: number;
  readonly path: string;
}

type StreamEvent = AccountEvent | RepoEvent;

/** At most this many events in one delivery (and under DO SQL's 100 KB statement limit, applied per event). */
const MAX_DELIVER_EVENTS = 100;

interface DeliverBody {
  readonly stream: StreamRef;
  /** In seq order, contiguous. The first follows the Tenant's last ack, or the batch isn't applied. */
  readonly events: readonly (StreamEvent | Unread)[];
}

/**
 * `acked`: every event up to it is applied, and the sender may prune them. `resendFrom`: the batch
 * didn't follow on; nothing of it was applied, and the sender resends from that seq. An event
 * the Tenant refuses (a contract bug between versions) is recorded and acked past, never retried.
 */
type DeliverAnswer =
  | { readonly acked: number; readonly refused: readonly number[] }
  | { readonly resendFrom: number };

export type {
  StreamKind,
  StreamRef,
  StreamEvent,
  AccountEvent,
  AccountSessionEvent,
  AccountRunEvent,
  AccountSpendEvent,
  AgentStopped,
  SessionMoment,
  SessionWhy,
  AccountChainEvent,
  AccountCreatedEvent,
  AccountRenamedEvent,
  AccountProfileEvent,
  AccountDeletedEvent,
  AccountPlanEvent,
  AccountRevokedEvent,
  AccountRetiredEvent,
  AccountGrantEvent,
  RepoEvent,
  RepoCreatedEvent,
  RepoMadeEvent,
  RepoRenamedEvent,
  RepoVisibilityEvent,
  RepoFactsEvent,
  RepoChecksEvent,
  RepoLabelEvent,
  RepoDeletedEvent,
  RepoRemovedEvent,
  RepoTagsReplacedEvent,
  FeedEvent,
  FeedRewordedEvent,
  FeedSubject as Subject,
  ReviewUpsertEvent,
  ReviewRemovedEvent,
  WikiPageEvent,
  WikiPageRemovedEvent,
  DeliverBody,
  DeliverAnswer,
};
export {
  MAX_DELIVER_EVENTS,
  MAX_SESSION_DETAIL,
  SEARCH_TEXT,
  SESSION_MOMENTS,
  SESSION_WHYS,
};
