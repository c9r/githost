// Run control (GitHub's re-run and cancel): what a writer (actions:write) asks of a workflow run.
//
// A re-run is a dispatch, like any start: it repeats the dispatch that first registered the run, with
// `workflow` set to the run's and `rerun` naming the run and, for a partial re-run, the jobs (the
// jobs that need them are added). It's admitted at the payer's Tenant and planned like any other
// (ci-dispatch-ops.ts sendDue), and then the run starts its next attempt. The run's page shows the
// dispatch while it waits (RunVal.dispatch).
//
// A cancel marks the run, ends its jobs that never started, and tells those that run to stop
// (ci-cancel-ops.ts).
//
// An approval lets a run that waits for one (a fork's pull whose author can't write here, held
// at registration) start: it's recorded on the run and in its run_approval decisions, under the
// decisions' author rule, and the run's next attempt is dispatched as a re-run of all its jobs.
import * as ActsSql from "../acts/acts-sql.ts";
import type * as Acts from "../acts/acts.ts";
import { HttpError } from "@githost/lib/http-error";
import * as DecisionsOps from "../decisions/decisions-ops.ts";
import type * as Issues from "../issues/issues.ts";
import { authorOf } from "../repo/acting.ts";
import type { Answer as CanAnswer } from "../repo/can.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Ci from "./ci.ts";
import * as CiCancelOps from "./ci-cancel-ops.ts";
import * as CiDefaultOps from "./ci-default-ops.ts";
import * as CiDispatchOps from "./ci-dispatch-ops.ts";
import type * as Dispatch from "./ci-dispatch.ts";
import * as CiDispatchSql from "./ci-dispatch-sql.ts";
import * as CiRerun from "./ci-rerun.ts";
import * as WatchesOnceArm from "../watches/watches-once-arm.ts";
import * as CiJobsOps from "./ci-jobs-ops.ts";
import * as CiRunsSql from "./ci-runs-sql.ts";

/** The conclusions a "re-run failed jobs" runs again, as GitHub's. */
const FAILED: readonly (Ci.Conclusion | null)[] = [
  "failure",
  "cancelled",
  "timed_out",
  "startup_failure",
];

/** A workflow_dispatch's most inputs, and their most bytes as JSON (main's, GitHub's). */
const MAX_DISPATCH_INPUTS = 25;
const MAX_DISPATCH_INPUT_BYTES = 65_535;
const WORKFLOW_PATH = /^\.github\/workflows\/[^/]+\.ya?ml$/;
const SHA = /^[0-9a-f]{40}$/;

/** Which jobs a re-run runs: all, the failed ones, or one. */
type RerunAsk =
  | { readonly kind: "all" }
  | { readonly kind: "failed" }
  | { readonly kind: "job"; readonly jobId: number };

function fail(status: number, type: string, message: string): never {
  throw new HttpError({ status, type, message });
}

/**
 * POST /ci/runs/:id/rerun, /rerun-failed-jobs, /ci/jobs/:id/rerun: one transaction, no subrequest.
 * 409 while the run is still going or a re-run of it waits; 422 when there's nothing to run again
 * or its workflow is off; 403 past 30 days (CiRerun.rerunClosed).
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
  const by = authorOf(answer);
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
    const closed = CiRerun.rerunClosed(run, now);
    if (closed !== null) fail(closed.status, closed.type, closed.message);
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
        CiJobsOps.MAX_JOBS,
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
      // A run that couldn't start has no job of its own to pick: the whole workflow runs again.
      if (!picked.some((j) => j.key === CiJobsOps.WORKFLOW_JOB))
        jobs = picked.flatMap((j) => (j.key === null ? [] : [j.key]));
    }
    const dispatchId = queueRerun(
      sql,
      run,
      first,
      jobs,
      ActsSql.put(sql, {
        ...answer.act,
        cause: CiRunsSql.selectAct(sql, runId),
      }),
      by,
      now,
    );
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
      act,
    },
    now,
    now,
  );
  CiDispatchOps.arm(sql, now);
  return dispatchId;
}

/**
 * POST /ci/workflows/dispatches: a writer's workflow_dispatch (actions:write), one transaction, no
 * subrequest. The workflow is a registered workflow's id, a file name under .github/workflows, or
 * its whole path (404 when it names none of these). The ref is a branch or a tag, as written or
 * short (`main`, `v1`); a commit sha is 422, as is a ref that names nothing. The inputs are at most
 * MAX_DISPATCH_INPUTS strings, numbers or booleans, at most MAX_DISPATCH_INPUT_BYTES as JSON. The
 * runner reads the workflow at the ref's commit and types the inputs against its `on.workflow_dispatch`
 * (crates/runner dispatch.rs); a workflow without that trigger runs nothing.
 */
function workflowDispatch(
  access: Repo.ContextAccess,
  answer: CanAnswer,
  ask: Ci.WorkflowDispatchAsk,
  now: number,
): Ci.WorkflowDispatched {
  const { context } = access;
  const { sql } = context;
  const repoId = context.entity.repoId;
  const by = authorOf(answer);
  const keys = Object.keys(ask.inputs);
  if (keys.length > MAX_DISPATCH_INPUTS)
    fail(422, "validation", "at most 25 inputs");
  if (JSON.stringify(ask.inputs).length > MAX_DISPATCH_INPUT_BYTES)
    fail(422, "validation", "inputs too large");
  return context.storage.transactionSync(() => {
    const { path, known } = workflowNamed(sql, repoId, ask.workflow);
    if (known !== undefined && known.state !== "active")
      fail(422, "validation", "the workflow is disabled: enable it to run it");
    const found = SHA.test(ask.ref) ? undefined : refOf(sql, ask.ref);
    if (found === undefined)
      fail(422, "validation", "No ref found for: " + ask.ref);
    const dispatchId = crypto.randomUUID();
    CiDispatchSql.insert(
      sql,
      {
        dispatchId,
        eventId: null,
        body: {
          event: "workflow_dispatch",
          sha: found.sha,
          ref: found.ref,
          inputs: ask.inputs,
          workflow: path,
        },
        actorId: by.accountId,
        actorOwnerId: by.ownerId,
        act: ActsSql.put(sql, answer.act),
      },
      now,
      now,
    );
    CiDispatchOps.arm(sql, now);
    return { dispatchId, workflow: path, ref: found.ref, sha: found.sha };
  });
}

/**
 * The workflow `name` means: a registered workflow's id, a file name under .github/workflows, or its
 * whole path. 404 when it can't be one; `known` is it as registered, if it is.
 */
function workflowNamed(
  sql: Repo.Context["sql"],
  repoId: number,
  name: string,
): { readonly path: string; readonly known: Ci.WorkflowVal | undefined } {
  if (/^\d+$/.test(name)) {
    const known =
      CiRunsSql.selectWorkflow(sql, repoId, Number(name)) ??
      fail(404, "not-found", "workflow not found");
    return { path: known.path, known };
  }
  const path = name.includes("/") ? name : ".github/workflows/" + name;
  if (!WORKFLOW_PATH.test(path)) fail(404, "not-found", "workflow not found");
  return { path, known: CiRunsSql.workflowAt(sql, repoId, path) };
}

/** PUT /ci/workflows/enabled: a workflow on or off (actions:write). One transaction, no subrequest. */
function enableWorkflow(
  access: Repo.ContextAccess,
  ask: Ci.WorkflowEnable,
  now: number,
): Ci.WorkflowVal {
  const { context } = access;
  const { sql } = context;
  const { repoId } = context.entity;
  return context.storage.transactionSync(() => {
    const { path, known } = workflowNamed(sql, repoId, ask.workflow);
    if (known === undefined) fail(404, "not-found", "workflow not found");
    CiDefaultOps.setEnabled(context, path, ask.enabled, now);
    return CiRunsSql.workflowAt(sql, repoId, path) ?? known;
  });
}

/** A branch or tag, by its whole name or its short one (a branch first, as main's): its commit. */
function refOf(
  sql: Repo.Context["sql"],
  ref: string,
): { readonly ref: string; readonly sha: string } | undefined {
  const names = ref.startsWith("refs/")
    ? /^refs\/(heads|tags)\//.test(ref)
      ? [ref]
      : []
    : ["refs/heads/" + ref, "refs/tags/" + ref];
  for (const name of names) {
    const r = RefsSql.select(sql, name);
    if (r !== undefined) return { ref: name, sha: r.peeled ?? r.oid };
  }
  return undefined;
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
      CiDispatchOps.changeOf(sql, first.body, run).author?.accountId ?? null,
      now,
    );
    if (refused !== null) fail(403, "forbidden", refused);
    CiRunsSql.setApproved(sql, runId, acting.actor, now);
    // It waits for nobody now: whoever was told hears so, unless the pull request has moved on to a
    // newer head, whose runs wait in its place.
    const on = CiDispatchOps.askedOn(sql, first.body, run);
    const moved =
      on.pull !== null &&
      PullsSql.selectRow(sql, on.pull)?.headOid !== run.headOid;
    CiJobsOps.recordRun(context, "runs.approved", run, acting.actor, now, {
      approvers: moved ? [] : CiRunsSql.selectApprovers(sql, runId),
      ...on,
    });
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
 * POST /ci/runs/:id/cancel: the run is marked, and its jobs end or are told to stop. A re-run
 * still waiting to start is cancelled with it. 409 for a run that's done. `by`: who asked (null
 * for a workflow's token), kept with the run.
 */
function cancel(
  access: Repo.ContextAccess,
  runId: number,
  now: number,
  by: Repo.Actor | null,
): Ci.RunVal {
  const { context } = access;
  const { sql } = context;
  const repoId = context.entity.repoId;
  return context.storage.transactionSync(() => {
    const run =
      CiRunsSql.selectRun(sql, repoId, runId) ??
      fail(404, "not-found", "no workflow run " + String(runId));
    const waiting = CiDispatchSql.rerunWaiting(sql, runId);
    if (waiting?.state === "pending") {
      CiDispatchSql.markEnded(
        sql,
        waiting,
        "cancelled",
        "cancelled before it started",
      );
      WatchesOnceArm.dispatchMoved(sql, waiting.body);
    } else if (run.status === "completed")
      fail(409, "conflict", "the run has finished: there's nothing to cancel");
    CiCancelOps.cancelRun(access, runId, now, { kind: "asked", by });
    return CiRunsSql.selectRun(sql, repoId, runId) ?? run;
  });
}

export type { RerunAsk };
export { approve, FAILED, rerun, cancel, workflowDispatch, enableWorkflow };
