// The ci aspect's dispatches: what Repo asks the engine's Runner to do (design/repo.md, ci). The
// wire shape is the runner's own (crates/runner reads it unchanged, the gateway's `Dispatch`), so
// the runner's port to the engine needs no translation.
import type * as Acts from "../acts/acts.ts";
import type * as Plan from "@githost/engine/plan";
import type * as Repo from "../repo/repo.ts";

/** A pull request's part of a dispatch, as the runner reads it (GitHub's `pull_request` context). */
interface DispatchPull {
  readonly number: number;
  readonly baseRef: string;
  readonly baseSha: string;
  readonly headRef: string;
  /**
   * The pull's head commit, for a pull_request_target dispatch, whose own sha is the default branch's
   * tip: what its changed paths are counted at, and what its jobs may never fetch from a fork.
   */
  readonly headSha?: string | undefined;
  readonly action?: string | undefined;
  readonly fork?: boolean | undefined;
  readonly author?: string | undefined;
  readonly headRepo?: string | undefined;
  readonly title?: string | undefined;
}

/** A re-run: run `runId` again, all of its jobs, or `jobs` (their keys) and the jobs that need them. */
interface DispatchRerun {
  readonly runId: number;
  readonly jobs?: readonly string[] | undefined;
}

/** A dispatch as the runner reads it: the gateway's wire `Dispatch`, field for field. */
interface DispatchWire {
  readonly dispatchId: string;
  /** `owner/name`, as it stands when sent. */
  readonly repo: string;
  readonly event: string;
  readonly sha: string;
  readonly ref: string;
  readonly before?: string | undefined;
  /** The login the run is for (`github.actor`), read when sent. */
  readonly actor: string;
  readonly pr?: DispatchPull | undefined;
  /** GitHub's action for an event whose types aren't a pull's (`release`'s), judged against `types`. */
  readonly action?: string | undefined;
  readonly inputs?:
    | { readonly [key: string]: string | number | boolean }
    | undefined;
  readonly workflow?: string | undefined;
  readonly rerun?: DispatchRerun | undefined;
  readonly vars?: { readonly [name: string]: string } | undefined;
  readonly headTitle?: string | undefined;
  /**
   * The workflows this event starts, already judged here (ci-default-ops.ts), for an event that runs
   * the default branch's: the runner is given no others, and doesn't judge their `on:` again.
   */
  readonly workflows?: readonly string[] | undefined;
  /** That event's own part of `github.event`: GitHub's webhook body, or `{schedule}`. */
  readonly payload?: { readonly [key: string]: unknown } | undefined;
  readonly mergeGroup?:
    | { readonly baseRef: string; readonly baseSha: string }
    | undefined;
}

/** What a dispatch stores: the wire body without what's read at send (its id, repo and actor). */
type DispatchBody = Omit<DispatchWire, "dispatchId" | "repo" | "actor">;

interface DispatchRef {
  readonly dispatchId: string;
}

interface DispatchDef extends DispatchRef {
  /** The event that made it (`e<seq>`), or null for a person's (workflow_dispatch, a re-run). */
  readonly eventId: string | null;
  readonly body: DispatchBody;
  /** Who the run is for: null for one made for no one, which is never sent. */
  readonly actorId: Repo.AccountId | null;
  /** That actor's owner, for an agent. */
  readonly actorOwnerId: Repo.AccountId | null;
  /** The act that asked for it (acts.ts): its runs are for whoever did it, and for what set that off. */
  readonly act: Acts.Id;
}

type DispatchState = "pending" | "sent" | "refused" | "failed" | "cancelled";

interface DispatchVal extends DispatchDef {
  readonly state: DispatchState;
  readonly tries: number;
  readonly nextAt: Repo.Millis | null;
  readonly sentAt: Repo.Millis | null;
  readonly error: string | null;
  readonly createdAt: Repo.Millis;
}

/** The ci_dispatches row as SQL holds it. */
type DispatchRow = {
  readonly dispatchId: string;
  readonly eventId: string | null;
  readonly body: string;
  readonly actorId: number | null;
  readonly actorOwnerId: number | null;
  readonly act: number;
  readonly state: DispatchState;
  readonly tries: number;
  readonly nextAt: number | null;
  readonly sentAt: number | null;
  readonly error: string | null;
  readonly createdAt: number;
};

/** A dispatch's workflow files at its commit, as the engine reads them (`workflows`, capped). */
interface DispatchWorkflows {
  readonly files: readonly {
    readonly path: string;
    readonly content: string;
  }[];
  /** Files were left out: past 100, or past 512 KiB each or 4 MiB in all. */
  readonly truncated: boolean;
  /** The commit, as GitHub's `github.event.head_commit` has it. */
  readonly head: Plan.Json;
  /** What the event changed, when a file asks; null when none does, or it can't be known. */
  readonly changed: readonly string[] | null;
}

export type {
  DispatchWorkflows as Workflows,
  DispatchPull as Pull,
  DispatchRerun as Rerun,
  DispatchWire as Wire,
  DispatchBody as Body,
  DispatchRef as Ref,
  DispatchDef as Def,
  DispatchVal as Val,
  DispatchState as State,
  DispatchRow as Row,
};
