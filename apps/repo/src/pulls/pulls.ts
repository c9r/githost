// The pulls aspect: pull requests, reviews, review comments and threads. Its tables: pulls,
// pull_reviewers, reviews, revisions, verdicts, review_threads, pending_reviews,
// pending_comments. A pull's title, body, labels and comments are its issue part (the issues
// aspect, same number).
import type * as Issues from "../issues/issues.ts";
import type * as Repo from "../repo/repo.ts";

type PullMergeMethod = "merge" | "squash" | "rebase";

/** One side of a pull: a branch and the commit it pointed at when last read. */
interface PullBranch {
  readonly ref: string;
  readonly oid: Repo.Oid;
  /** The repository the branch is in: this one, or a fork. */
  readonly repoId: number;
}

/** The head side. A fork's head can be deleted under an open pull. */
interface PullHead extends PullBranch {
  /** When the fork holding the head was deleted, or null. */
  readonly goneAt: Repo.Millis | null;
}

interface PullMerged {
  readonly at: Repo.Millis;
  readonly by: Repo.Actor;
  readonly oid: Repo.Oid;
  readonly method: PullMergeMethod;
}

/** Whether the head merges into the base cleanly, as last computed. */
type PullMergeable = "clean" | "conflicting" | "unknown";

/** Whose move it is, as one place decides it (the stored waiting-on every reader gets). */
interface PullWaitingOn {
  readonly kind: "author" | "reviewers" | "merger" | "nobody";
  readonly accounts: readonly Repo.AccountId[];
}

/** The author's relation to the repository when the pull was opened. */
type PullAuthorRelation =
  | "owner"
  | "member"
  | "collaborator"
  | "contributor"
  | "first-time"
  | "none";

/** The reviews' outcome so far: the latest verdict per reviewer, combined. */
type PullReviewState = "none" | "commented" | "approved" | "changes_requested";

interface PullAutoMerge {
  readonly enabledBy: Repo.Actor;
  readonly method: PullMergeMethod;
  readonly commitTitle: string | null;
  readonly commitMessage: string | null;
}

/** Where a pull stands in its base's merge queue, if the base merges through one. */
interface PullQueueEntry {
  readonly position: number;
  readonly state: "queued" | "building" | "landing" | "failed";
  readonly enqueuedAt: Repo.Millis;
}

/** Provenance: the agent sessions that produced the pull's commits. */
interface PullSession {
  readonly sessionId: string;
  readonly agentId: Repo.AccountId;
  readonly attachedAt: Repo.Millis;
}

interface PullRef extends Repo.Ref {
  readonly number: number;
}

interface PullDef extends PullRef {
  readonly head: PullHead;
  readonly base: PullBranch;
  readonly draft: boolean;
}

interface PullVal extends PullDef, Repo.Versioned {
  readonly issue: Issues.Val;
  /** A merged pull is closed too (its issue part's state). */
  readonly merged: PullMerged | null;
  readonly mergeable: PullMergeable;
  readonly reviewState: PullReviewState;
  readonly waitingOn: PullWaitingOn;
  readonly requestedReviewers: readonly Repo.AccountId[];
  readonly requestedTeams: readonly number[];
  readonly autoMerge: PullAutoMerge | null;
  readonly authorRelation: PullAuthorRelation;
  readonly commits: number;
  readonly reviewComments: number;
  /** Read by GET /pulls/:n only (null in lists): the queue entry and the sessions. */
  readonly queue: PullQueueEntry | null;
  readonly queueRequired: boolean;
  readonly sessions: readonly PullSession[] | null;
}

/** POST /pulls. The head may name a fork's branch by its repository. */
interface PullCreate {
  readonly title: string;
  readonly body?: string | undefined;
  readonly head: string;
  readonly headRepoId?: number | undefined;
  readonly base: string;
  readonly draft?: boolean | undefined;
  readonly maintainerCanModify?: boolean | undefined;
}

/** PATCH /pulls/:n. */
interface PullPatch {
  readonly title?: string | undefined;
  readonly body?: string | undefined;
  readonly state?: "open" | "closed" | undefined;
  readonly base?: string | undefined;
  readonly draft?: boolean | undefined;
}

/** POST /pulls/:n/merge. `expectedHead` refuses with conflict if the head moved. */
interface PullMerge {
  readonly method?: PullMergeMethod | undefined;
  readonly commitTitle?: string | undefined;
  readonly commitMessage?: string | undefined;
  readonly expectedHead?: Repo.Oid | undefined;
}

interface PullQuery extends Repo.PageParams {
  readonly state?: "open" | "closed" | "all" | undefined;
  readonly head?: string | undefined;
  readonly base?: string | undefined;
  readonly sort?:
    | "created"
    | "updated"
    | "popularity"
    | "long-running"
    | undefined;
  readonly direction?: "asc" | "desc" | undefined;
}

type ReviewVerdict = "APPROVE" | "REQUEST_CHANGES" | "COMMENT";
type ReviewState =
  | "PENDING"
  | "COMMENTED"
  | "APPROVED"
  | "CHANGES_REQUESTED"
  | "DISMISSED";

interface ReviewRef extends Repo.Ref {
  readonly reviewId: number;
}

interface ReviewVal extends ReviewRef, Repo.Versioned {
  readonly pull: number;
  readonly author: Repo.Actor;
  readonly state: ReviewState;
  readonly body: string;
  /** The head the review was given against. */
  readonly commitOid: Repo.Oid;
  readonly submittedAt: Repo.Millis | null;
}

/** POST /pulls/:n/reviews. Without `event`, the review stays pending (the author's draft). */
interface ReviewCreate {
  readonly event?: ReviewVerdict | undefined;
  readonly body?: string | undefined;
  readonly commitOid?: Repo.Oid | undefined;
  readonly comments?: readonly ReviewCommentCreate[] | undefined;
}

type DiffSide = "LEFT" | "RIGHT";

interface ReviewCommentCreate {
  readonly path: string;
  readonly body: string;
  readonly line: number;
  readonly side?: DiffSide | undefined;
  readonly startLine?: number | undefined;
  readonly startSide?: DiffSide | undefined;
}

/** A comment on a line of the diff. A thread is a root comment and its replies. */
interface ReviewCommentVal extends Repo.Versioned {
  readonly commentId: number;
  readonly pull: number;
  readonly reviewId: number | null;
  readonly author: Repo.Actor;
  readonly body: string;
  readonly path: string;
  /** null once the line is outdated by a later push. */
  readonly line: number | null;
  readonly side: DiffSide;
  readonly startLine: number | null;
  readonly startSide: DiffSide | null;
  readonly commitOid: Repo.Oid;
  readonly originalCommitOid: Repo.Oid;
  readonly originalLine: number;
  readonly originalStartLine: number | null;
  readonly diffHunk: string;
  readonly inReplyTo: number | null;
  readonly reactions: Issues.ReactionCounts;
  readonly createdAt: Repo.Millis;
  readonly updatedAt: Repo.Millis | null;
}

interface ReviewThreadVal {
  readonly threadId: number;
  readonly pull: number;
  readonly path: string;
  readonly resolved: {
    readonly at: Repo.Millis;
    readonly by: Repo.Actor;
  } | null;
  readonly outdated: boolean;
  readonly comments: readonly ReviewCommentVal[];
}

export type {
  PullMergeMethod as MergeMethod,
  PullBranch as Branch,
  PullHead as Head,
  PullMerged as Merged,
  PullMergeable as Mergeable,
  PullWaitingOn as WaitingOn,
  PullAuthorRelation as AuthorRelation,
  PullReviewState as ReviewStateSummary,
  PullAutoMerge as AutoMerge,
  PullQueueEntry as QueueEntry,
  PullSession as Session,
  PullRef as Ref,
  PullDef as Def,
  PullVal as Val,
  PullCreate as Create,
  PullPatch as Patch,
  PullMerge as Merge,
  PullQuery as Query,
  ReviewVerdict,
  ReviewState,
  ReviewRef,
  ReviewVal,
  ReviewCreate,
  DiffSide,
  ReviewCommentCreate,
  ReviewCommentVal,
  ReviewThreadVal,
};
