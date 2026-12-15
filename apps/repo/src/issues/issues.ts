// The issues aspect: issues (and the issue part of every pull request), comments, labels,
// milestones, reactions and the timeline. Its tables: issues, comments, labels, milestones,
// issue_labels, issue_assignees, issue_events, reactions.
import type * as Repo from "../repo/repo.ts";

const REACTIONS = [
  "+1",
  "-1",
  "laugh",
  "confused",
  "heart",
  "hooray",
  "rocket",
  "eyes",
] as const;
type IssueReaction = (typeof REACTIONS)[number];

/** Counts per reaction, and the total. */
interface IssueReactionCounts {
  readonly total: number;
  readonly counts: Readonly<Record<IssueReaction, number>>;
}

type IssueState = "open" | "closed";
type IssueStateReason = "completed" | "not_planned" | "reopened" | "duplicate";

interface IssueRef extends Repo.Ref {
  readonly number: number;
}

interface IssueDef extends IssueRef {
  readonly title: string;
  readonly body: string;
  readonly author: Repo.Actor;
}

interface IssueVal extends IssueDef, Repo.Versioned {
  /** True for a pull request's issue part. Its pull fields come from the pulls aspect. */
  readonly isPull: boolean;
  readonly state: IssueState;
  readonly stateReason: IssueStateReason | null;
  readonly locked: boolean;
  readonly labels: readonly LabelVal[];
  readonly assignees: readonly Repo.AccountId[];
  readonly milestone: MilestoneVal | null;
  readonly comments: number;
  readonly reactions: IssueReactionCounts;
  readonly createdAt: Repo.Millis;
  readonly updatedAt: Repo.Millis;
  readonly closedAt: Repo.Millis | null;
  readonly closedBy: Repo.Actor | null;
}

/** POST /issues. */
interface IssueCreate {
  readonly title: string;
  readonly body?: string | undefined;
  readonly labels?: readonly string[] | undefined;
  readonly assignees?: readonly Repo.AccountId[] | undefined;
  readonly milestone?: number | null | undefined;
}

/** PATCH /issues/:n. Each field needs its own permission (triage for labels, write for others). */
interface IssuePatch {
  readonly title?: string | undefined;
  readonly body?: string | undefined;
  readonly state?: IssueState | undefined;
  readonly stateReason?: IssueStateReason | null | undefined;
  readonly labels?: readonly string[] | undefined;
  readonly assignees?: readonly Repo.AccountId[] | undefined;
  readonly milestone?: number | null | undefined;
}

/** GET /issues filters. */
interface IssueQuery extends Repo.PageParams {
  readonly state?: IssueState | "all" | undefined;
  readonly labels?: readonly string[] | undefined;
  readonly assignee?: Repo.AccountId | "none" | "any" | undefined;
  readonly author?: Repo.AccountId | undefined;
  readonly mentioned?: Repo.AccountId | undefined;
  readonly milestone?: number | "none" | "any" | undefined;
  readonly since?: Repo.Millis | undefined;
  readonly sort?: "created" | "updated" | "comments" | undefined;
  readonly direction?: "asc" | "desc" | undefined;
  /** Include pull requests (GitHub's issue lists do). */
  readonly pulls?: boolean | undefined;
}

interface CommentRef extends Repo.Ref {
  readonly commentId: number;
}

interface CommentDef extends CommentRef {
  readonly issue: number;
  readonly author: Repo.Actor;
  readonly body: string;
}

interface CommentVal extends CommentDef, Repo.Versioned {
  readonly reactions: IssueReactionCounts;
  readonly createdAt: Repo.Millis;
  readonly updatedAt: Repo.Millis | null;
}

interface LabelRef extends Repo.Ref {
  readonly name: string;
}

interface LabelDef extends LabelRef {
  /** Six hex digits, no `#`. */
  readonly color: string;
  readonly description: string | null;
}

interface LabelVal extends LabelDef {
  readonly labelId: number;
  readonly isDefault: boolean;
}

interface MilestoneRef extends Repo.Ref {
  readonly number: number;
}

interface MilestoneDef extends MilestoneRef {
  readonly title: string;
  readonly description: string | null;
  readonly dueOn: Repo.Millis | null;
}

interface MilestoneVal extends MilestoneDef {
  readonly state: IssueState;
  readonly creator: Repo.Actor;
  readonly openIssues: number;
  readonly closedIssues: number;
  readonly createdAt: Repo.Millis;
  readonly updatedAt: Repo.Millis;
  readonly closedAt: Repo.Millis | null;
}

/** What a timeline event is: GitHub's event names, kept open (an unknown name stays readable). */
type IssueEventName =
  | "closed"
  | "reopened"
  | "labeled"
  | "unlabeled"
  | "assigned"
  | "unassigned"
  | "milestoned"
  | "demilestoned"
  | "renamed"
  | "locked"
  | "unlocked"
  | "referenced"
  | "cross-referenced"
  | "merged"
  | "head_ref_deleted"
  | "head_ref_restored"
  | "head_ref_force_pushed"
  | "review_requested"
  | "review_request_removed"
  | "ready_for_review"
  | "convert_to_draft"
  | "auto_merge_enabled"
  | "auto_merge_disabled"
  | "added_to_merge_queue"
  | "removed_from_merge_queue"
  | (string & {});

interface IssueEventVal {
  readonly eventId: number;
  readonly issue: number;
  readonly event: IssueEventName;
  readonly actor: Repo.Actor;
  readonly at: Repo.Millis;
  /**
   * The event's own facts: a label's name, a rename's from and to, the commit a reference names,
   * a reviewer requested. Its keys depend on `event`. A reader ignores keys it doesn't know.
   */
  readonly data: Readonly<Record<string, string | number | boolean | null>>;
}

/** One entry of GET /issues/:n/timeline, in time order. */
type IssueTimelineItem =
  | { readonly kind: "comment"; readonly comment: CommentVal }
  | { readonly kind: "event"; readonly event: IssueEventVal }
  | {
      readonly kind: "review";
      readonly reviewId: number;
      readonly at: Repo.Millis;
    };

export type {
  IssueReaction as Reaction,
  IssueReactionCounts as ReactionCounts,
  IssueState as State,
  IssueStateReason as StateReason,
  IssueRef as Ref,
  IssueDef as Def,
  IssueVal as Val,
  IssueCreate as Create,
  IssuePatch as Patch,
  IssueQuery as Query,
  CommentRef,
  CommentDef,
  CommentVal,
  LabelRef,
  LabelDef,
  LabelVal,
  MilestoneRef,
  MilestoneDef,
  MilestoneVal,
  IssueEventName as EventName,
  IssueEventVal as EventVal,
  IssueTimelineItem as TimelineItem,
};
export { REACTIONS };
