// The ci aspect's dispatches: what Repo asks the engine's Runner to do (design/repo.md, ci). The
// wire shape is the runner's own (crates/runner reads it unchanged, the gateway's `Dispatch`), so
// the runner's port to the engine needs no translation.
import type { JobPerms } from "@githost/lib/claims";
import type * as Repo from "../repo/repo.ts";

/** A pull request's part of a dispatch, as the runner reads it (GitHub's `pull_request` context). */
interface DispatchPull {
  readonly number: number;
  readonly baseRef: string;
  readonly baseSha: string;
  readonly headRef: string;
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
  /**
   * A pull dispatch's `github.event`: GitHub's pull_request body, made when it's sent (ci-dispatch-ops
   * pullBodyOf). Apart from `payload` because a runner that doesn't know it must still judge the
   * workflows' `types`: one that reads `payload` would take them as judged and start them all.
   */
  readonly pullPayload?: { readonly [key: string]: unknown } | undefined;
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

/** What the Runner said to a send: taken (202, or 409: it has it already), or try again later. */
type DispatchSent =
  | { readonly kind: "taken" }
  /** The runner answered that this dispatch is wrong for it (a final 4xx): nothing retries it. */
  | { readonly kind: "refused"; readonly error: string }
  | { readonly kind: "retry"; readonly error: string };

/** A dispatch's workflow files at its commit, as the engine reads them (`workflows`, capped). */
interface DispatchWorkflows {
  readonly files: readonly {
    readonly path: string;
    readonly content: string;
  }[];
  /** Files were left out: past 100, or past 512 KiB each or 4 MiB in all. */
  readonly truncated: boolean;
}

/** One job of a registration: its key in the workflow, its name, and the keys it needs. */
interface RegisterJob {
  readonly key: string;
  readonly name: string;
  readonly needs: readonly string[];
  /** The job's `permissions:` as the runner read them, capped to what a job's claims carry; null for the default. */
  readonly perms: JobPerms | null;
}

/** `POST /ci/dispatches/:id/runs`: the run the runner made of one workflow of the dispatch. */
interface RegisterBody {
  /** `.github/workflows/<file>`. */
  readonly workflowPath: string;
  readonly workflowName: string;
  readonly jobs: readonly RegisterJob[];
  /** The run's display title (a push's head commit subject), when the dispatch has none. */
  readonly title?: string | undefined;
  /** The workflow's `concurrency:`, as the runner evaluated it (ci-concurrency-ops.ts). */
  readonly concurrency?:
    | { readonly group: string; readonly cancelInProgress: boolean }
    | undefined;
}

/** What a registration made, or made before: the run and each job's id by key. */
interface Registered {
  readonly runId: number;
  readonly runNumber: number;
  /** The run's attempt these jobs are: 1, or a re-run's next (GITHUB_RUN_ATTEMPT). */
  readonly attempt: number;
  readonly jobs: readonly { readonly key: string; readonly jobId: number }[];
  /** Start nothing: the run waits for a writer's approval (a fork's author can't write here). */
  readonly cancelled?: boolean | undefined;
  /**
   * The repository's secrets, opened, for this run's steps (the runner masks them in its logs):
   * none for a fork's pull, nor for a run that waits.
   */
  readonly secrets?: { readonly [name: string]: string } | undefined;
  /** With `concurrency` asked: the run's place in its group (pending: ask again before starting). */
  readonly concurrency?: "running" | "pending" | "cancelled" | undefined;
}

export type {
  RegisterJob,
  RegisterBody,
  Registered,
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
  DispatchSent as Sent,
};
