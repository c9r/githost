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
  /** Each reviewer's latest verdict, newest first: at most MAX_VERDICTS. */
  readonly verdicts: readonly ReviewVerdict[];
  /** More reviewers gave verdicts than `verdicts` holds (the oldest are left out). */
  readonly verdictsMore: boolean;
}

/** The most reviewers' verdicts an entry carries. */
const MAX_VERDICTS = 30;

/** A reviewer's latest verdict on a pull request. */
interface ReviewVerdict {
  readonly accountId: number;
  readonly state: "approved" | "changes_requested" | "dismissed";
  /** Given at the pull's current revision (nothing pushed since). */
  readonly current: boolean;
}

/** A pull request as a reader lists it: their own verdict, not everyone's. */
interface ReviewListedPull extends Omit<ReviewPull, "verdicts"> {
  /**
   * The reader's latest verdict; null when they gave none (or, with `verdictsMore`, when theirs is
   * older than the verdicts the entry carries).
   */
  readonly myVerdict: Omit<ReviewVerdict, "accountId"> | null;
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
