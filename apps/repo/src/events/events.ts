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

/** What the event is about. */
interface EventSubject {
  readonly kind:
    | "repo"
    | "ref"
    | "issue"
    | "comment"
    | "pull"
    | "review"
    | "release"
    | "run"
    | "job"
    | "check"
    | "status"
    | "webhook"
    | (string & {});
  /** Its id within the repository: an issue's number, a ref's name, a run's id. */
  readonly id: string;
}

interface EventDef {
  /** `<aspect>.<action>`: `issues.opened`, `pulls.merged`, `refs.pushed`, `repo.deleted`. */
  readonly type: `${string}.${string}`;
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
  EventDef as Def,
  EventVal as Val,
};
