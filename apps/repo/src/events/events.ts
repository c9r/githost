// The events aspect: what happened in the repository, appended in the transaction of the write it
// records. Repo's own shape: `<aspect>.<action>` and the subject's id. GitHub's event names and
// webhook payloads are built from these by @githost/github-shapes, never here.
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
  | "pull"
  | "review"
  | "review-comment"
  | "release"
  | "run"
  | "job"
  | "suite"
  | "check"
  | "status"
  | "webhook";

/**
 * The event types of plat-actors' aspects. collab's aspects (issues, pulls, merge, record) add theirs
 * to EventType as they land; nothing appends a type that isn't in the union.
 */
type ShellEventType =
  | "repo.created"
  | "repo.edited"
  | "repo.deleted"
  | "repo.transferred"
  | "repo.forked"
  /** One per ref an update moved: `old` zero for a create, `new` zero for a delete. */
  | "refs.pushed"
  | "releases.created"
  | "releases.published"
  | "releases.edited"
  | "releases.deleted"
  | "runs.requested"
  | "runs.in_progress"
  | "runs.completed"
  | "jobs.queued"
  | "jobs.waiting"
  | "jobs.in_progress"
  | "jobs.completed"
  | "suites.requested"
  | "suites.completed"
  | "checks.created"
  | "checks.completed"
  | "checks.rerequested"
  | "statuses.created"
  | "webhooks.created"
  | "webhooks.edited"
  | "webhooks.deleted";

type EventType = ShellEventType;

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
}

interface EventVal extends EventDef {
  readonly seq: number;
  readonly at: Repo.Millis;
}

export type {
  EventJson as Json,
  EventSubject as Subject,
  EventSubjectKind as SubjectKind,
  EventType as Type,
  EventDef as Def,
  EventVal as Val,
};
