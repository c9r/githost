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
  readonly additions: number;
  readonly deletions: number;
  readonly changedFiles: number;
  /** The pull's current revision: a verdict given at it is current. */
  readonly revision: number;
  /**
   * The reviewers' latest verdicts that changed most recently, at most MAX_VERDICTS: the Tenant
   * keeps each by (pull, reviewer), so one that changed earlier is already held.
   */
  readonly verdicts: readonly ReviewVerdict[];
}

/** The most reviewers' verdicts one entry carries. */
const MAX_VERDICTS = 30;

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
  /** Accounts asked to review, or assigned. */
  readonly involved: readonly number[];
  readonly updatedAt: number;
  /** Comments on the conversation. */
  readonly comments: number;
  /** A pull request's own state; null for an issue. */
  readonly pull: ReviewPull | null;
}

/**
 * An entry as a reader lists it: with the reader's role on its repository (null signed out), and of
 * a pull request's verdicts only the reader's own.
 */
interface ReviewListed extends Omit<ReviewEntry, "pull"> {
  readonly pull: ReviewListedPull | null;
  readonly role: Reach.Role | null;
  /** A pull request's wait: since when it has waited on whom it waits on; null for an issue. */
  readonly waitingSince: number | null;
}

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
  readonly cursor: string | null;
  readonly limit: number;
}

interface ReviewsAnswer {
  readonly reviews: readonly ReviewListed[];
  readonly cursor: string | null;
}

export type {
  ReviewsAnswer,
  ReviewEntry as Entry,
  ReviewListed as Listed,
  ReviewListedPull as ListedPull,
  ReviewPull as Pull,
  ReviewVerdict as Verdict,
  ReviewsQuery as Query,
};
export { MAX_VERDICTS };
