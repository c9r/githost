// The events aspect: what happened in the repository, appended in the transaction of the write it
// records. Repo's own shape: `<aspect>.<action>` and the subject's id. GitHub's event names and
// webhook payloads are built from these by @githost/github-shapes, never here.
import type * as Acts from "../acts/acts.ts";
import type * as Notify from "../notify/notify.ts";
import type * as Repo from "../repo/repo.ts";

/** A JSON value as an event's payload holds it. */
type EventJson =
  | string
  | number
  | boolean
  | null
  | readonly EventJson[]
  | { readonly [key: string]: EventJson };

/**
 * What an event can be about: closed, so a reader (github-shapes' deliveries, the Tenant's ingest)
 * can switch on it exhaustively. A comment's kind says which: on an issue or a pull request's
 * conversation, or on a pull request's diff (GitHub's issue_comment and pull_request_review_comment).
 */
type EventSubjectKind =
  | "repo"
  | "ref"
  | "issue"
  | "issue-comment"
  | "file"
  | "label"
  | "milestone"
  | "pull"
  | "review"
  | "review-comment"
  | "release"
  | "run"
  | "job"
  | "suite"
  | "check"
  | "status"
  | "webhook"
  /** A branch protection rule, by its normalized pattern. */
  | "protection"
  /** Someone with a direct grant here, by account id. */
  | "member"
  /** A commit (provenance's session attached by API): its full sha. */
  | "commit"
  /** A budget an agent here spends from, by the id of the agent whose it is. */
  | "budget";

/**
 * The event types of plat-actors' aspects. collab's aspects (issues, pulls, merge, record) add theirs
 * to EventType as they land; nothing appends a type that isn't in the union.
 */
type ShellEventType =
  | "repo.created"
  | "repo.edited"
  | "repo.deleted"
  /** A deleted repository restored within its window (repo-ops.ts restoreRepo). */
  | "repo.restored"
  /** A deleted repository purged: by an admin, or at the window's end. The last the stream sends. */
  | "repo.purged"
  | "repo.transferred"
  | "repo.forked"
  /** One per ref an update moved: `old` zero for a create, `new` zero for a delete. */
  | "refs.pushed"
  | "releases.created"
  | "releases.published"
  | "releases.edited"
  | "releases.deleted"
  | "runs.requested"
  /** A fork's held run approved, by its approver. Ours: GitHub has no event for it. */
  | "runs.approved"
  | "runs.in_progress"
  | "runs.completed"
  | "jobs.queued"
  | "jobs.waiting"
  | "jobs.in_progress"
  | "jobs.completed"
  /** The one suite event GitHub sends a repository's webhooks: `requested` goes only to Apps. */
  | "suites.completed"
  | "checks.created"
  | "checks.completed"
  | "checks.rerequested"
  | "statuses.created"
  | "webhooks.created"
  | "webhooks.edited"
  | "webhooks.deleted"
  /** A branch protection rule written for a pattern not protected before (GitHub's branch_protection_rule). */
  | "protection.created"
  | "protection.edited"
  | "protection.deleted"
  /** A collaborator given a role here, another one, or none (members-ops.ts). */
  | "members.added"
  | "members.edited"
  | "members.removed";

/**
 * collab's event types. An issue's and a pull request's shared actions carry each aspect's prefix,
 * so `issues.labeled` is an issue's and `pulls.labeled` a pull request's (GitHub's issues and
 * pull_request events); the subject kind says which comment or review a comment event is about.
 */
type CollabEventType =
  | "issues.opened"
  | "issues.edited"
  | "issues.renamed"
  | "issues.closed"
  // An issue file deleted (record-events.ts); `was` holds its last row, since nothing else does.
  | "issues.deleted"
  | "issues.reopened"
  | "issues.labeled"
  | "issues.unlabeled"
  | "issues.assigned"
  | "issues.unassigned"
  | "issues.milestoned"
  | "issues.demilestoned"
  | "issues.locked"
  | "issues.unlocked"
  // Sub-issues (GitHub's sub_issues event): on the parent, a sub-issue added or removed; on the
  // sub-issue, its parent added or removed.
  // Its issue type set or taken off (GitHub's issues.typed and issues.untyped).
  | "issues.typed"
  | "issues.untyped"
  | "issues.sub_issue_added"
  | "issues.sub_issue_removed"
  | "issues.parent_issue_added"
  | "issues.parent_issue_removed"
  // Issue dependencies (GitHub's issue_dependencies event): on the blocked issue, then on its blocker.
  | "issues.blocked_by_added"
  | "issues.blocked_by_removed"
  | "issues.blocking_added"
  | "issues.blocking_removed"
  | "issues.restored"
  | "issues.comment_created"
  // Another issue or pull request named this one (issues-xref.ts): its subscribers hear the sentence.
  | "issues.cross_referenced"
  | "issues.comment_edited"
  | "issues.comment_deleted"
  | "issues.comment_restored"
  | "issues.reaction_created"
  | "issues.reaction_deleted"
  | "issues.label_created"
  | "issues.label_edited"
  | "issues.label_deleted"
  | "issues.label_restored"
  | "issues.milestone_created"
  | "issues.milestone_edited"
  | "issues.milestone_closed"
  | "issues.milestone_opened"
  | "issues.milestone_deleted"
  | "issues.milestone_restored"
  | "pulls.opened"
  | "pulls.edited"
  | "pulls.renamed"
  | "pulls.closed"
  | "pulls.reopened"
  | "pulls.labeled"
  | "pulls.unlabeled"
  | "pulls.assigned"
  | "pulls.unassigned"
  | "pulls.milestoned"
  | "pulls.demilestoned"
  | "pulls.locked"
  | "pulls.unlocked"
  | "pulls.restored"
  | "pulls.synchronized"
  | "pulls.ready_for_review"
  | "pulls.converted_to_draft"
  | "pulls.review_requested"
  | "pulls.review_request_removed"
  | "pulls.base_changed"
  | "pulls.merged"
  | "pulls.head_deleted"
  | "pulls.head_restored"
  | "pulls.review_submitted"
  | "pulls.review_edited"
  | "pulls.review_dismissed"
  | "pulls.review_restored"
  | "pulls.review_comment_created"
  | "pulls.review_comment_edited"
  | "pulls.review_comment_deleted"
  | "pulls.review_comment_restored"
  | "pulls.thread_resolved"
  | "pulls.thread_unresolved"
  | "pulls.pending_discarded"
  | "pulls.pending_restored"
  | "merge.auto_merge_enabled"
  | "merge.auto_merge_disabled"
  | "merge.auto_merge_refused"
  | "merge.auto_merge_restored"
  | "merge.checked"
  | "merge_queue.added"
  | "merge_queue.removed"
  | "decisions.asked"
  | "decisions.delegated"
  | "decisions.taken_back"
  | "decisions.decided"
  | "decisions.reopened"
  | "decisions.withdrawn"
  | "decisions.restored"
  // The record (record-ops.ts): a diff changed an issue file or its comments; tells whom it names.
  | "record.file_changed"
  // Provenance (provenance-http.ts): a session attached to commits by API, its own audit trail.
  | "provenance.session_attached"
  // Spend (spend-ops.ts tellSpent): the budget an agent worked on an issue here from is used up.
  | "budget.spent"
  // Overlaps (overlaps-ops.ts recordFound): a push made its branch newly share paths with others' open
  // work: one row per push, naming the first of them and how many more (rows from before 2026-12-19
  // were one per pair, with no `more`).
  | "overlap.found";

type EventType = ShellEventType | CollabEventType;

/** What the event is about. */
interface EventSubject {
  readonly kind: EventSubjectKind;
  /** Its id within the repository: an issue's number, a ref's name, a run's id. */
  readonly id: string;
}

interface EventDef {
  /** `<aspect>.<action>`: `refs.pushed`, `repo.deleted`. */
  readonly type: EventType;
  /** null for work done for no one (a scheduled close, a watchdog). */
  readonly actor: Repo.Actor | null;
  readonly subject: EventSubject;
  /** The event's facts, as the type defines them. Readers ignore keys they don't know. */
  readonly payload: { readonly [key: string]: EventJson };
  /** Accounts the event mentions: the Tenant's notify computes recipients from them at ingest. */
  readonly mentions?: readonly Repo.AccountId[] | undefined;
  /**
   * The members of the teams it mentions, as the org's Tenant answered at the write: notify tells
   * the first page (team_mention) as it records the event, and the rest from the queue. Not kept in
   * the log: only notify reads it.
   */
  readonly teamMentions?: Notify.TeamMentions | undefined;
  /**
   * The sentence that names the subject, on issues.cross_referenced: for the notifications made as the
   * event is recorded. Not kept in the log, which keeps no one's words (words.ts).
   */
  readonly sentence?: string | undefined;
}

/** Whose act an event was, for what it sets off: a workflow, a register.ts's hooks. */
interface EventBy {
  /** The act's row (acts.ts): Acts.NOBODY for work done for no one. */
  readonly act: Acts.Id;
  /**
   * What it's about isn't the actor's: a fork's code, a commit someone else brought, words from
   * another repository. A hook hears it as a stranger's, whoever the actor is.
   */
  readonly foreign?: boolean | undefined;
}

/**
 * Whose act an event was, as they stood when they did it, for register.ts's hooks: `writer`, someone
 * who could write here; `stranger`, someone who couldn't, whom a hook hears only when it says so;
 * `mod`, a hook's own, which sets none off; `limited`, a writer whose credential couldn't push (a
 * token, job or grant without contents:write), heard as a writer's act but never starting an agent.
 */
type EventStanding = "writer" | "limited" | "stranger" | "mod";

interface EventVal extends EventDef {
  readonly seq: number;
  readonly at: Repo.Millis;
}

export type {
  EventJson as Json,
  EventBy as By,
  EventStanding as Standing,
  EventSubject as Subject,
  EventSubjectKind as SubjectKind,
  EventType as Type,
  EventDef as Def,
  EventVal as Val,
};
