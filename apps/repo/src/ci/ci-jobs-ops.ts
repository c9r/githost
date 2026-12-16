// A workflow job's life as its runner reports it (design/repo.md, ci): `POST
// /ci/dispatches/:id/jobs/:jobId` sets the job's status, conclusion and steps, settles its run from
// all its jobs, and records what changed, in one transaction and no subrequest. A job reported
// running gets its own claims (lib's `job` kind) in the answer, signed after the transaction: the
// token the job presents as its GITHUB_TOKEN. The runner is told to stop when its attempt was
// superseded or its run's cancel was asked; nothing a stopped job says lands.
import { capPerms, type JobPerms } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import * as RecordEvent from "../events/record.ts";
import * as MergeQueueOps from "../merge-queue/merge-queue-ops.ts";
import * as MergeQueuePath from "../merge-queue/merge-queue-path.ts";
import { mintJobClaims } from "../repo/mint.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Ci from "./ci.ts";
import type * as Dispatch from "./ci-dispatch.ts";
import * as CiChargeOps from "./ci-charge-ops.ts";
import * as CiConcurrencySql from "./ci-concurrency-sql.ts";
import * as CiOps from "./ci-ops.ts";
import * as CiDispatchSql from "./ci-dispatch-sql.ts";
import * as CiRunsSql from "./ci-runs-sql.ts";
import * as CiSql from "./ci-sql.ts";

/** A job's claims when its workflow asks for nothing: contents and metadata read (GitHub's restricted default). */
const DEFAULT_JOB_PERMS: JobPerms = { contents: "read", metadata: "read" };
/** A job's most steps (GitHub's 1000). */
const MAX_STEPS = 1000;
const MAX_NAME = 255;

const JOB_STATUSES: readonly Ci.Status[] = [
  "queued",
  "in_progress",
  "completed",
];
const CONCLUSIONS: readonly Ci.Conclusion[] = [
  "success",
  "failure",
  "neutral",
  "cancelled",
  "skipped",
  "timed_out",
  "action_required",
];

/** The claims a running job gets, decided in the transaction and signed after it. */
interface JobMint {
  readonly run: number;
  readonly job: number;
  readonly attempt: number;
  readonly perms: JobPerms;
}

const contract = (message: string): never => {
  throw new HttpError({ status: 400, type: "contract", message });
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const isMillis = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

const optionalMillis = (v: unknown, field: string): number | undefined => {
  if (v === undefined || v === null) return undefined;
  return isMillis(v)
    ? v
    : contract(field + " must be milliseconds since the epoch");
};

function stepOf(v: unknown): Ci.Step {
  if (!isRecord(v))
    return contract(
      "each step is {number, name, status, conclusion?, startedAt?, completedAt?}",
    );
  const { number, name, status, conclusion } = v;
  if (typeof number !== "number" || !Number.isSafeInteger(number) || number < 1)
    contract("a step's number is a positive integer");
  if (typeof name !== "string" || name.length > MAX_NAME)
    contract("a step's name is at most 255 characters");
  if (!JOB_STATUSES.includes(status as Ci.Status))
    contract("a step's status is queued, in_progress or completed");
  if (
    conclusion !== undefined &&
    conclusion !== null &&
    !CONCLUSIONS.includes(conclusion as Ci.Conclusion)
  )
    contract("a step's conclusion is one of " + CONCLUSIONS.join(", "));
  return {
    number: number as number,
    name: name as string,
    status: status as Ci.Status,
    conclusion:
      status === "completed"
        ? ((conclusion as Ci.Conclusion | undefined) ?? null)
        : null,
    startedAt: optionalMillis(v.startedAt, "a step's startedAt") ?? null,
    completedAt: optionalMillis(v.completedAt, "a step's completedAt") ?? null,
  };
}

/** The report's body, checked whole: a body this deploy can't read is a 400. */
function parseJobReport(body: unknown): Ci.JobReport {
  if (!isRecord(body)) return contract("Body must be an object");
  const { status, conclusion, steps } = body;
  if (!JOB_STATUSES.includes(status as Ci.Status))
    contract("status is queued, in_progress or completed");
  if (
    conclusion !== undefined &&
    conclusion !== null &&
    !CONCLUSIONS.includes(conclusion as Ci.Conclusion)
  )
    contract("conclusion is one of " + CONCLUSIONS.join(", "));
  if (
    steps !== undefined &&
    (!Array.isArray(steps) || steps.length > MAX_STEPS)
  )
    contract("steps is a list of at most " + String(MAX_STEPS));
  const startedAt = optionalMillis(body.startedAt, "startedAt");
  const completedAt = optionalMillis(body.completedAt, "completedAt");
  // Its workflow commands' annotations (::error and the like), checked as the checks API checks them.
  const annotations = CiOps.annotationsOf(body.annotations);
  return {
    status: status as Ci.Status,
    ...(conclusion === undefined || conclusion === null
      ? {}
      : { conclusion: conclusion as Ci.Conclusion }),
    ...(startedAt === undefined ? {} : { startedAt }),
    ...(completedAt === undefined ? {} : { completedAt }),
    ...(steps === undefined ? {} : { steps: (steps as unknown[]).map(stepOf) }),
    ...(annotations.length === 0 ? {} : { annotations }),
  };
}

/**
 * A run's state from its jobs' (GitHub's): completed when all are, with the worst conclusion first
 * (action_required, failure, timed_out, cancelled), skipped when every job was, else success;
 * otherwise in progress once any job left the queue.
 */
function rollup(jobs: readonly CiRunsSql.JobState[]): CiRunsSql.JobState {
  if (jobs.length > 0 && jobs.every((j) => j.status === "completed")) {
    const cs = new Set(jobs.map((j) => j.conclusion));
    for (const worst of [
      "action_required",
      "failure",
      "timed_out",
      "cancelled",
    ] as const)
      if (cs.has(worst)) return { status: "completed", conclusion: worst };
    return {
      status: "completed",
      conclusion: jobs.every((j) => j.conclusion === "skipped")
        ? "skipped"
        : "success",
    };
  }
  return {
    status: jobs.some((j) => j.status !== "queued") ? "in_progress" : "queued",
    conclusion: null,
  };
}

const notFound = (jobId: number): never => {
  throw new HttpError({
    status: 404,
    type: "not-found",
    message: "job " + String(jobId) + " not found",
  });
};

/**
 * Run `run` is asked for, in its caller's transaction: GitHub's workflow_run `requested`, once an
 * attempt, when it's sure to be a run (registered, held, or ended before a runner took it). Not
 * when its placeholder is made: one the runner doesn't start goes without a trace.
 */
function recordRequested(
  context: Repo.Context,
  run: Ci.RunVal,
  now: number,
): void {
  recordRun(context, "runs.requested", run, run.triggeringActor, now);
}

/** An event of run `run` as it stands, by `actor`, in its caller's transaction. */
function recordRun(
  context: Repo.Context,
  type: "runs.requested" | "runs.approved",
  run: Ci.RunVal,
  actor: Repo.Actor,
  now: number,
): void {
  const standing = CiRunsSql.selectStanding(context.sql, run.runId);
  RecordEvent.event(
    context,
    {
      type,
      actor,
      subject: { kind: "run", id: String(run.runId) },
      payload: {
        workflowId: run.workflowId,
        runNumber: run.runNumber,
        attempt: run.attempt,
        headOid: run.headOid,
        status: run.status,
        conclusion: run.conclusion,
      },
    },
    now,
    standing,
  );
}

/**
 * Job `job` of `run` is made, queued, in its caller's transaction: GitHub's workflow_job `queued`
 * and, since a job is its check run, check_run `created`. Not for a job a re-run carries over.
 */
function recordQueued(
  context: Repo.Context,
  run: Ci.RunVal,
  job: Ci.CheckVal,
  now: number,
): void {
  const actor = run.triggeringActor;
  const standing = CiRunsSql.selectStanding(context.sql, run.runId);
  const id = String(job.checkId);
  RecordEvent.event(
    context,
    {
      type: "jobs.queued",
      actor,
      subject: { kind: "job", id },
      payload: {
        runId: run.runId,
        attempt: run.attempt,
        name: job.name,
        status: job.status,
        conclusion: job.conclusion,
      },
    },
    now,
    standing,
  );
  RecordEvent.event(
    context,
    {
      type: "checks.created",
      actor,
      subject: { kind: "check", id },
      payload: {
        name: job.name,
        headOid: job.headOid,
        status: job.status,
        conclusion: job.conclusion,
      },
    },
    now,
    standing,
  );
}

/**
 * A job's new state, in its caller's transaction: the job, its events, its rank at its head (the
 * merge aspects told when what counts there moved), and its run's rollup and the run's events. The
 * job as it is now.
 */
function writeJob(
  access: Repo.ContextAccess,
  before: Ci.CheckVal,
  run: Ci.RunVal,
  report: Ci.JobReport,
  now: number,
): Ci.CheckVal {
  const { context } = access;
  const { sql } = context;
  const repoId = context.entity.repoId;
  const runId = run.runId;
  const jobId = before.checkId;
  const completed = report.status === "completed";
  const started =
    report.startedAt ??
    before.startedAt ??
    (report.status === "queued" ? null : now);
  const after = CiRunsSql.updateJob(
    sql,
    repoId,
    before,
    {
      status: report.status,
      conclusion: completed ? (report.conclusion ?? "failure") : null,
      steps: report.steps ?? before.steps,
      startedAt: started,
      completedAt: completed ? (report.completedAt ?? now) : null,
    },
    now,
  );
  // The job is its check run: its annotations are the check's, kept as far as a check keeps them.
  if (report.annotations !== undefined)
    CiSql.appendAnnotations(sql, jobId, report.annotations, now);
  // Who asked for this attempt: the re-runner on a re-run, as GitHub's sender.
  const actor = run.triggeringActor;
  const standing = CiRunsSql.selectStanding(sql, runId);
  if (after.status !== before.status) {
    RecordEvent.event(
      context,
      {
        type: ("jobs." + after.status) as "jobs.in_progress",
        actor,
        subject: { kind: "job", id: String(jobId) },
        payload: {
          runId,
          attempt: run.attempt,
          name: after.name,
          status: after.status,
          conclusion: after.conclusion,
        },
      },
      now,
      standing,
    );
    if (completed)
      RecordEvent.event(
        context,
        {
          type: "checks.completed",
          actor,
          subject: { kind: "check", id: String(jobId) },
          payload: {
            name: after.name,
            headOid: after.headOid,
            status: after.status,
            conclusion: after.conclusion,
          },
        },
        now,
        standing,
      );
  }
  if (
    CiSql.checkRank(after.status, after.conclusion) !==
    CiSql.checkRank(before.status, before.conclusion)
  )
    MergeQueueOps.checksChanged(
      access,
      MergeQueuePath.domainPath,
      after.headOid,
      now,
    );
  const state = rollup(CiRunsSql.selectJobStates(sql, runId, run.attempt));
  if (state.status !== run.status || state.conclusion !== run.conclusion) {
    CiRunsSql.updateRunState(sql, runId, state, now);
    if (state.status !== run.status && state.status !== "queued") {
      const payload = {
        workflowId: run.workflowId,
        runNumber: run.runNumber,
        attempt: run.attempt,
        headOid: run.headOid,
        status: state.status,
        conclusion: state.conclusion,
      };
      RecordEvent.event(
        context,
        {
          type: ("runs." + state.status) as "runs.in_progress",
          actor,
          subject: { kind: "run", id: String(runId) },
          payload,
        },
        now,
        standing,
      );
      // The attempt finished: its minutes are charged to the payer (queued here, sent after).
      if (state.status === "completed")
        CiChargeOps.queueCharge(context, runId, run.attempt, now);
      if (state.status === "completed")
        RecordEvent.event(
          context,
          {
            type: "suites.completed",
            actor,
            subject: { kind: "suite", id: String(run.suiteId) },
            payload,
          },
          now,
          standing,
        );
    }
  }
  return after;
}

/**
 * The report's writes, in one transaction: the job, its rank at its head, its events, its run's
 * rollup and the run's events, and the merge aspects told when what counts at the head moved.
 * Answers whether to stop and, for a job now running, the claims to sign.
 */
function applyJobReport(
  access: Repo.ContextAccess,
  ref: Dispatch.Ref,
  jobId: number,
  report: Ci.JobReport,
  now: number,
): { readonly cancel: boolean; readonly mint: JobMint | null } {
  const { context } = access;
  const { sql } = context;
  const repoId = context.entity.repoId;
  return context.storage.transactionSync(() => {
    const before = CiRunsSql.selectJob(sql, repoId, jobId) ?? notFound(jobId);
    const runId = before.runId ?? notFound(jobId);
    // A dispatch's claims reach its own run attempts' jobs only: a superseded attempt's runner
    // can't report the next attempt's.
    if (
      before.attempt === null ||
      !CiDispatchSql.registeredRun(sql, ref, runId, before.attempt)
    )
      throw new HttpError({
        status: 403,
        type: "forbidden",
        message: "job " + String(jobId) + " isn't this dispatch's",
      });
    const run = CiRunsSql.selectRun(sql, repoId, runId) ?? notFound(jobId);
    // A runner still on a superseded attempt is told to stop; a finished job stays finished.
    if (before.attempt !== run.attempt) return { cancel: true, mint: null };
    if (before.status === "completed")
      return { cancel: run.cancelRequested, mint: null };
    const after = writeJob(access, before, run, report, now);
    const cancel =
      run.cancelRequested || CiConcurrencySql.jobCancelled(sql, jobId);
    if (cancel || after.status !== "in_progress") return { cancel, mint: null };
    return {
      cancel,
      mint: {
        run: runId,
        job: jobId,
        attempt: run.attempt,
        perms:
          CiRunsSql.selectJobPerms(sql, jobId) ?? capPerms(DEFAULT_JOB_PERMS),
      },
    };
  });
}

/** The report, then the running job's claims signed (no subrequest: the ring is the Worker's own). */
async function reportJob(
  access: Repo.ContextAccess,
  ref: Dispatch.Ref,
  jobId: number,
  report: Ci.JobReport,
  now: number,
): Promise<Ci.JobAnswer> {
  const { cancel, mint } = applyJobReport(access, ref, jobId, report, now);
  if (mint === null) return { cancel };
  const token = await mintJobClaims(access.context.env.SERVICE_KEYS, {
    repoId: access.context.entity.repoId,
    ...mint,
  });
  return { cancel, token };
}

export type { JobMint };
export {
  CONCLUSIONS,
  DEFAULT_JOB_PERMS,
  MAX_STEPS,
  parseJobReport,
  recordQueued,
  recordRequested,
  recordRun,
  rollup,
  applyJobReport,
  reportJob,
  writeJob,
};
