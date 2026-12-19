// The reviews aspect's contract: the Tenant's index of pull requests and issues, for review pages,
// built from the Repo streams' `review/upsert` and `review/removed`.

import type * as Reach from "../reach/reach.ts";

/** A pull request as the Repo held it at its last event: what a review list shows of it. */
interface ReviewPull {
  readonly baseRef: string;
  readonly draft: boolean;
  /** The decisive verdict at the current head, else whether anyone reviewed. */
  readonly reviewState: "none" | "commented" | "approved" | "changes_requested";
  /** "unknown" until computed for the current head. */
  readonly mergeable: "clean" | "conflicting" | "unknown";
  /** Whose move it is. */
  readonly waitingOn: {
    readonly kind: "author" | "reviewers" | "merger" | "nobody";
    readonly accounts: readonly number[];
  };
  readonly additions: number | null;
  readonly deletions: number | null;
  readonly changedFiles: number | null;
  /** The pull's current revision: a verdict given at it is current. */
  readonly revision: number;
  /**
   * The reviewers' latest verdicts that changed most recently, at most MAX_VERDICTS: the Tenant
   * keeps each by (pull, reviewer), so one that changed earlier is already held.
   */
  readonly verdicts: readonly ReviewVerdict[];
  /**
   * The checks the base's protection rule requires that fail at the head, in the rule's order (at
   * most 10): why it waits on its author, named on a list's row. [] in entries from before.
   */
  readonly failingRequired: readonly string[];
  /**
   * Where each of failingRequired says to look (its check run's or status's URL), by position;
   * null without one. [] in entries from before.
   */
  readonly failingUrls: readonly (string | null)[];
  /**
   * Every check run and status at the head, rolled up (required or not): failing over pending over
   * passing; null when none reported, and in entries from before.
   */
  readonly checks: "failing" | "pending" | "passing" | null;
}

/** The most reviewers' verdicts one entry carries. */
const MAX_VERDICTS = 30;

/** The most failing required checks one entry names (pulls-checks.ts keeps to it). */
const MAX_FAILING_REQUIRED = 10;

/** The longest failing check's URL an entry carries; a longer one is left out (null). */
const MAX_FAILING_URL = 2000;

/** A reviewer's latest verdict on a pull request. */
interface ReviewVerdict {
  readonly accountId: number;
  readonly state: "approved" | "changes_requested" | "dismissed";
  /** The revision it was given at. */
  readonly revision: number;
}

/** A pull request as a reader lists it: their own verdict, not everyone's. */
interface ReviewListedPull extends Omit<ReviewPull, "verdicts"> {
  /** The reader's latest verdict, and whether it was given at the current revision; null for none. */
  readonly myVerdict: {
    readonly state: ReviewVerdict["state"];
    readonly current: boolean;
  } | null;
}

interface ReviewEntry {
  readonly repoId: number;
  readonly number: number;
  readonly kind: "issue" | "pull";
  readonly state: "open" | "closed" | "merged";
  readonly title: string;
  readonly authorId: number;
  /** Accounts asked to review, or assigned: `assignees` and `requested`, each once. */
  readonly involved: readonly number[];
  /** Its assignees, every one (the Repo caps them). */
  readonly assignees: readonly number[];
  /** A pull request's requested reviewers that are accounts (a team's request isn't listed). */
  readonly requested: readonly number[];
  /** Its labels that aren't deleted, by id (at most the Repo's MAX_LABELS): repo/label names them. */
  readonly labelIds: readonly number[];
  /** Its parent's number, in its repository (sub-issues); null for none. */
  readonly parent: number | null;
  /** Its organization's issue type, by id (the Tenant's issue_types); null for none. */
  readonly typeId: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  /** When it was last closed (a merge closes too); null while open, or never closed. */
  readonly closedAt: number | null;
  /** When a pull request merged; null otherwise. */
  readonly mergedAt: number | null;
  /** Comments on the conversation. */
  readonly comments: number;
  /** A pull request's own state; null for an issue. */
  readonly pull: ReviewPull | null;
  /** A pull request's merge queue entry; null when it isn't queued, and for an issue. */
  readonly queue: ReviewQueue | null;
}

/**
 * A pull's merge queue entry as the Repo sends it, with every change to how it shows: its place
 * is its base's entries ahead of it by seq, counted when it's read, so an entry leaving sends
 * nothing for those behind it.
 */
interface ReviewQueue {
  readonly base: string;
  readonly seq: number;
  /** As a pull shows it (the Repo's Pulls.QueueEntry state). */
  readonly state: "queued" | "building" | "landing" | "failed";
  readonly enqueuedAt: number;
}

/** A pull's merge queue entry as a list shows it (the Repo's own GET /pulls shape). */
interface ReviewListedQueue {
  /** 1 for the head of its base's queue. */
  readonly position: number;
  readonly state: ReviewQueue["state"];
  readonly enqueuedAt: number;
}

/**
 * An entry as a reader lists it: with the reader's role on its repository (null signed out), and of
 * a pull request's verdicts only the reader's own.
 */
interface ReviewListed extends Omit<
  ReviewEntry,
  | "pull"
  | "assignees"
  | "requested"
  | "labelIds"
  | "queue"
  | "parent"
  | "typeId"
> {
  readonly pull: ReviewListedPull | null;
  readonly queue: ReviewListedQueue | null;
  /** Its labels, as they're named now, by name. */
  readonly labels: readonly ReviewListedLabel[];
  readonly role: Reach.Role | null;
  /** A pull request's wait: since when it has waited on whom it waits on; null for an issue. */
  readonly waitingSince: number | null;
}

/** A repository's label as the Tenant keeps it (repo/label): deleted ones stay, hidden. */
interface ReviewLabel {
  readonly labelId: number;
  readonly name: string;
  /** Six hex digits, without the #. */
  readonly color: string;
  readonly deleted: boolean;
}

/** A label as a list shows it on an entry. */
interface ReviewListedLabel {
  readonly name: string;
  readonly color: string;
}

/** The most labels one entry carries: the Repo's MAX_LABELS. */
const MAX_LABELS = 100;

/** The most label: qualifiers one search narrows by, and the most names in one (label:a,b). */
const MAX_NARROW_LABELS = 10;

/** An inclusive range of whole numbers; null leaves a side open. */
interface ReviewRange {
  readonly min: number | null;
  readonly max: number | null;
}

/**
 * What an issue and pull request search narrows to beyond the list's own filters (those of main's
 * qualifiers the reviews table answers exactly; reviews-narrow.ts carries it on the wire).
 */
interface ReviewNarrow {
  /** author: the entry's author. */
  readonly authorId?: number | undefined;
  /** assignee: one of the entry's assignees. */
  readonly involvedId?: number | undefined;
  /** no:assignee: none assigned. */
  readonly noAssignee?: boolean | undefined;
  /** review-requested: an account asked to review it. */
  readonly requestedId?: number | undefined;
  /** mentions: an account it mentioned, in its body or any comment, ever. */
  readonly mentionedId?: number | undefined;
  /** commenter: an account that commented on its conversation, ever. */
  readonly commenterId?: number | undefined;
  /** involves: its author, or anyone it assigned, asked to review, mentioned or heard from. */
  readonly involvesId?: number | undefined;
  /** user: or org: the account that owns its repository. */
  readonly ownerId?: number | undefined;
  /**
   * label: each group's labels, by name (case-insensitive), of which the entry carries at least
   * one; it carries one of every group's. At most MAX_NARROW_LABELS groups of as many names.
   */
  readonly labels?: readonly (readonly string[])[] | undefined;
  /** no:label: it carries none. */
  readonly noLabel?: boolean | undefined;
  /** parent-issue: a sub-issue of this number, in the read's repository (the query's repo:). */
  readonly parent?: number | undefined;
  /** type: its issue type, by name (case-insensitive), as its organization names it now. */
  readonly type?: string | undefined;
  /** has:parent-issue (true) or no:parent-issue (false): a sub-issue, or not one. */
  readonly hasParent?: boolean | undefined;
  /** has:type (true) or no:type (false): an issue type its organization still has, or none. */
  readonly typed?: boolean | undefined;
  /** has:sub-issues (true) or no:sub-issues (false): the parent of one or more, or of none. */
  readonly subIssues?: boolean | undefined;
  /** is:merged (true) or is:unmerged (false): pull requests, merged or closed without it. */
  readonly merged?: boolean | undefined;
  /** draft: or is:draft: pull requests that are (or aren't) drafts. */
  readonly draft?: boolean | undefined;
  /** comments: how many comments on the conversation. */
  readonly comments?: ReviewRange | undefined;
  /** updated: the last update, in ms since the epoch. */
  readonly updated?: ReviewRange | undefined;
  /** created:, closed: and merged: likewise (an open entry has no closed time; an issue no merge). */
  readonly created?: ReviewRange | undefined;
  readonly closed?: ReviewRange | undefined;
  readonly mergedAt?: ReviewRange | undefined;
  /**
   * archived: entries of archived repositories only (true), of the rest only (false), or both
   * ("any"). Absent: a list spanning repositories leaves archived ones out, as GitHub's dashboard
   * search does (`archived:false`); one repository's list (`repoId`) keeps its own.
   */
  readonly archived?: boolean | "any" | undefined;
  /** Count the matches on a first page (the answer's `total`). */
  readonly count?: boolean | undefined;
  /**
   * The search's last word may be the start of one, as a picker narrows while someone types
   * (web's Add item `#` picker); absent, every word is whole, as GitHub's search reads them.
   */
  readonly prefix?: boolean | undefined;
}

/** The matches a first page counted: at most MAX_COUNT, past which `capped`. */
interface ReviewTotal {
  readonly count: number;
  readonly capped: boolean;
}

/**
 * Who a review/upsert's own event adds to the entry's people, beyond its whole lists: the accounts
 * it mentions (at most 50, the Repo's cap per text) and, for a comment, its author. These only
 * grow, so no count of them is ever capped.
 */
interface ReviewPeopleAdded {
  readonly mentioned: readonly number[];
  readonly commenter: number | null;
}

/** The most matches a source counts: past it, the total says "at least". */
const MAX_COUNT = 1000;

interface ReviewsQuery {
  readonly filter: "involved" | "authored" | "all";
  readonly state: "open" | "closed" | "all";
  /** One repository's; null: all. Ordered by updatedAt, newest first. */
  readonly repoId: number | null;
  /** Issues or pull requests only; null: both. */
  readonly kind: ReviewEntry["kind"] | null;
  /** Words every title must hold (issue and pull request search); null or blank: no search. */
  readonly q: string | null;
  /**
   * Newest update first (absent: the default), or the longest waiting first: open pull requests
   * only, by since when each has waited on whom it waits on.
   */
  readonly sort?: "updated" | "waiting";
  /** A search's qualifiers; absent: none. */
  readonly narrow?: ReviewNarrow | undefined;
  readonly cursor: string | null;
  readonly limit: number;
}

interface ReviewsAnswer {
  readonly reviews: readonly ReviewListed[];
  readonly cursor: string | null;
  /** The matches the reader sees, when the narrowing asked to count and this was a first page. */
  readonly total?: ReviewTotal | undefined;
  /**
   * The permissions the reader's token or grant lacks among those the entries asked for need
   * (`issues`, `pull_requests`): such entries aren't here, but for a public repository's. Absent
   * when it lacks none.
   */
  readonly withheld?: readonly string[] | undefined;
}

export type {
  ReviewsAnswer,
  ReviewEntry as Entry,
  ReviewListed as Listed,
  ReviewListedPull as ListedPull,
  ReviewPull as Pull,
  ReviewVerdict as Verdict,
  ReviewsQuery as Query,
  ReviewNarrow as Narrow,
  ReviewRange as Range,
  ReviewTotal as Total,
  ReviewPeopleAdded as PeopleAdded,
  ReviewLabel as Label,
  ReviewListedLabel as ListedLabel,
  ReviewQueue as Queue,
  ReviewListedQueue as ListedQueue,
};
export {
  MAX_COUNT,
  MAX_FAILING_REQUIRED,
  MAX_FAILING_URL,
  MAX_LABELS,
  MAX_NARROW_LABELS,
  MAX_VERDICTS,
};
