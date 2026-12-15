// Run control (GitHub's re-run and cancel): what a writer (actions:write) asks of a workflow run.
//
// A re-run is a dispatch, like any start: it repeats the dispatch that first registered the run, with
// `workflow` set to the run's and `rerun` naming the run and, for a partial re-run, the jobs (the
// runner adds the jobs that need them). It's admitted at the payer's Tenant and sent like any other
// (ci-dispatch-ops.ts sendDue); when the runner registers it, the run starts its next attempt
// (registerRerun). The run's page shows the dispatch while it waits (RunVal.dispatch).
//
// A cancel marks the run. The runner hears it in the answer to its next job report ({cancel: true})
// and stops; jobs it never reports stay as they were, as on GitHub when a runner is gone.
//
// An approval lets a run that waits for one (a fork's pull whose author can't write here, held at
// registration) start: it's recorded on the run and in its run_approval decisions, under the
// decisions' author rule, and the run's next attempt is dispatched as a re-run of all its jobs.
import * as ActsSql from "../acts/acts-sql.ts";
import type * as Acts from "../acts/acts.ts";
import { HttpError } from "@githost/lib/http-error";
import * as DecisionsOps from "../decisions/decisions-ops.ts";
import type * as Issues from "../issues/issues.ts";
import type { Answer as CanAnswer } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Ci from "./ci.ts";
import * as CiDispatchOps from "./ci-dispatch-ops.ts";
import type * as Dispatch from "./ci-dispatch.ts";
import * as CiDispatchSql from "./ci-dispatch-sql.ts";
import * as CiRunsSql from "./ci-runs-sql.ts";

/** The conclusions a "re-run failed jobs" runs again, as GitHub's. */
const FAILED: readonly (Ci.Conclusion | null)[] = [
  "failure",
  "cancelled",
  "timed_out",
  "startup_failure",
];

/** Which jobs a re-run runs: all, the failed ones, or one. */
type RerunAsk =
  | { readonly kind: "all" }
  | { readonly kind: "failed" }
  | { readonly kind: "job"; readonly jobId: number };

function fail(status: number, type: string, message: string): never {
  throw new HttpError({ status, type, message });
}

/** The account a control is by: can() let only an account through actions:write. */
function byOf(answer: CanAnswer): Repo.Actor {
  const id = answer.subject.accountId;
  if (id === null) throw new Error("run control needs an account");
  return { accountId: id, ownerId: answer.subject.ownerId };
}

/**
 * POST /ci/runs/:id/rerun, /rerun-failed-jobs, /ci/jobs/:id/rerun: one transaction, no subrequest.
 * 409 while the run is still going or a re-run of it waits; 422 when there's nothing to run again.
 */
function rerun(
  access: Repo.ContextAccess,
  answer: CanAnswer,
  runId: number,
  ask: RerunAsk,
  now: number,
): Ci.Rerun {
  const { context } = access;
  const { sql } = context;
  const repoId = context.entity.repoId;
  const by = byOf(answer);
  return context.storage.transactionSync(() => {
    const run =
      CiRunsSql.selectRun(sql, repoId, runId) ??
      fail(404, "not-found", "no workflow run " + String(runId));
    if (run.status !== "completed")
      fail(
        409,
        "conflict",
        "the run is still going: cancel it, or wait for it to finish",
      );
    if (held(sql, repoId, run))
      fail(
        409,
        "conflict",
        "the run waits for approval: approve it to start it",
      );
    // One in flight at a time: a pending one, or one a runner has and hasn't registered yet.
    const waiting = CiDispatchSql.rerunWaiting(sql, runId)?.state;
    if (waiting === "pending" || waiting === "sent")
      fail(409, "conflict", "a re-run of this run is already waiting to start");
    const workflow = CiRunsSql.selectWorkflow(sql, repoId, run.workflowId);
    if (workflow?.state !== "active")
      fail(422, "validation", "the workflow is disabled: enable it to re-run");
    const first =
      CiDispatchSql.firstDispatchOf(sql, runId) ??
      fail(
        422,
        "validation",
        "this run wasn't started by a dispatch, so it can't be re-run",
      );
    let jobs: string[] | undefined;
    if (ask.kind !== "all") {
      const last = CiRunsSql.selectJobs(
        sql,
        repoId,
        runId,
        run.attempt,
        0,
        CiDispatchOps.MAX_JOBS,
      );
      const picked =
        ask.kind === "failed"
          ? last.filter((j) => FAILED.includes(j.conclusion))
          : last.filter((j) => j.checkId === ask.jobId);
      if (ask.kind === "job" && picked.length === 0)
        fail(
          404,
          "not-found",
          "no job " + String(ask.jobId) + " in the run's latest attempt",
        );
      if (picked.length === 0)
        fail(422, "validation", "no job of the run's latest attempt failed");
      jobs = picked.flatMap((j) => (j.key === null ? [] : [j.key]));
    }
    const dispatchId = queueRerun(sql, run, first, jobs, by, now);
    return { runId, attempt: run.attempt + 1, dispatchId };
  });
}

/** Whether `run`'s latest attempt waits for approval (CiDispatchOps.holdRun). */
function held(
  sql: Repo.Context["sql"],
  repoId: number,
  run: Ci.RunVal,
): boolean {
  return CiDispatchOps.awaitsApproval(
    run,
    CiRunsSql.selectJobs(sql, repoId, run.runId, run.attempt, 0, 2),
  );
}

/**
 * Dispatch `run`'s next attempt: its first dispatch's body again, with the run's workflow and
 * `rerun` naming it (and `jobs`, for a partial re-run), by `by`, whose act `act` the run's earlier one
 * is the cause of; armed to send. Its id.
 */
function queueRerun(
  sql: Repo.Context["sql"],
  run: Ci.RunVal,
  first: { readonly body: Dispatch.Body },
  jobs: readonly string[] | undefined,
  act: Acts.Id,
  by: Repo.Actor,
  now: number,
): string {
  const runId = run.runId;
  const dispatchId = crypto.randomUUID();
  CiDispatchSql.insert(
    sql,
    {
      dispatchId,
      eventId: null,
      body: {
        ...first.body,
        workflow: run.workflowPath,
        rerun: jobs === undefined ? { runId } : { runId, jobs: [...jobs] },
      },
      actorId: by.accountId,
      actorOwnerId: by.ownerId,
    },
    now,
    now,
  );
  CiDispatchOps.arm(sql, now);
  return dispatchId;
}

/**
 * POST /ci/runs/:id/approve: a run waiting for approval starts. The pull's author's side can't
 * approve (DecisionsOps.approveRun, which settles the run's open approval decisions); the approval
 * is kept on the run; its next attempt is dispatched (queueRerun, all jobs). 403 for a run with no
 * pending approval or an approver the author rule refuses. One transaction, no subrequest.
 */
function approve(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  runId: number,
  now: number,
): Ci.Rerun {
  const { context } = access;
  const { sql } = context;
  const repoId = context.entity.repoId;
  return context.storage.transactionSync(() => {
    const run =
      CiRunsSql.selectRun(sql, repoId, runId) ??
      fail(404, "not-found", "no workflow run " + String(runId));
    if (!held(sql, repoId, run))
      fail(403, "forbidden", "this workflow run has no pending approval");
    const waiting = CiDispatchSql.rerunWaiting(sql, runId)?.state;
    if (waiting === "pending" || waiting === "sent")
      fail(
        409,
        "conflict",
        "this run is already approved and waiting to start",
      );
    const first =
      CiDispatchSql.firstDispatchOf(sql, runId) ??
      fail(422, "validation", "this run wasn't started by a dispatch");
    const refused = DecisionsOps.approveRun(
      access,
      acting,
      runId,
      first.body.pr?.number ?? null,
      now,
    );
    if (refused !== null) fail(403, "forbidden", refused);
    CiRunsSql.setApproved(sql, runId, acting.actor, now);
    const dispatchId = queueRerun(
      sql,
      run,
      first,
      undefined,
      ActsSql.put(sql, {
        ...acting.act,
        cause: CiRunsSql.selectAct(sql, runId),
      }),
      acting.actor,
      now,
    );
    return { runId, attempt: run.attempt + 1, dispatchId };
  });
}

/**
 * POST /ci/runs/:id/cancel: the run is marked, and its runner stops at its next report. A re-run
 * still waiting to start is cancelled with it. 409 for a run that's done.
 */
function cancel(
  access: Repo.ContextAccess,
  runId: number,
  now: number,
): Ci.RunVal {
  const { context } = access;
  const { sql } = context;
  const repoId = context.entity.repoId;
  return context.storage.transactionSync(() => {
    const run =
      CiRunsSql.selectRun(sql, repoId, runId) ??
      fail(404, "not-found", "no workflow run " + String(runId));
    const waiting = CiDispatchSql.rerunWaiting(sql, runId);
    if (waiting?.state === "pending")
      CiDispatchSql.markEnded(
        sql,
        waiting,
        "cancelled",
        "cancelled before it started",
      );
    else if (run.status === "completed")
      fail(409, "conflict", "the run has finished: there's nothing to cancel");
    if (run.status !== "completed") CiRunsSql.requestCancel(sql, runId, now);
    return CiRunsSql.selectRun(sql, repoId, runId) ?? run;
  });
}

export type { RerunAsk };
export { approve, FAILED, rerun, cancel };
