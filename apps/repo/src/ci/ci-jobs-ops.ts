// A workflow job's life as its runner reports it (design/repo.md, ci): `POST /ci/running/:jobId`
// sets the job's status, conclusion, steps and outputs, settles its run from all its jobs, and
// records what changed, in one transaction and no subrequest. Its answer says whether to stop: the
// run's cancel was asked, or the job's own. Once a job is over its run takes its next step
// (ci-step-ops.ts), and its container is stopped (ci-pump-ops.ts), whoever said it was over: its
// runner, a cancel, or the pump when it's heard from no more.
import type { JobPerms } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import * as RecordEvent from "../events/record.ts";
import * as MergeQueueOps from "../merge-queue/merge-queue-ops.ts";
import * as MergeQueuePath from "../merge-queue/merge-queue-path.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Ci from "./ci.ts";
import * as CiChargeOps from "./ci-charge-ops.ts";
import * as CiOps from "./ci-ops.ts";
import type * as Plans from "./ci-plans.ts";
import * as CiPlansSql from "./ci-plans-sql.ts";
import * as CiRunsSql from "./ci-runs-sql.ts";
import * as CiSql from "./ci-sql.ts";

/** A job's claims when its workflow asks for nothing: contents and metadata read (GitHub's restricted default). */
const DEFAULT_JOB_PERMS: JobPerms = { contents: "read", metadata: "read" };
/** A job's most steps (GitHub's 1000). */
const MAX_STEPS = 1000;
const MAX_NAME = 255;
/** A run's most jobs, a matrix's each counted (GitHub's limit for one matrix, and the planner's). */
const MAX_JOBS = 256;
/** A job's outputs' most characters, names and values as JSON, and all of a run's together. */
const MAX_OUTPUTS = 256 * 1024;
const MAX_RUN_OUTPUTS = 4 * 1024 * 1024;
/** The one job of a run none of whose own could start: not a job id. */
const WORKFLOW_JOB = "(workflow)";
/** The most of a reason an annotation carries. */
const MAX_REASON = 4096;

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

/** Why a job ends when its runner didn't say so: what its page shows. Failed, unless it's `cancelled`. */
interface Failure {
  readonly title: string;
  readonly why: string;
  readonly cancelled?: true | undefined;
  /** Its row in the causes table, where the job ended for one (a machine's, not its steps'). */
  readonly cause?: Ci.Cause | undefined;
}

/** The causes a job may end with (Ci.Cause), as a runner's report may name them. */
const CAUSES: readonly Ci.Cause[] = [
  "machine-stuck",
  "machine-lost",
  "never-taken",
  "no-machine",
  "stop-unconfirmed",
];

/** Why a job told to stop, whose machine went before its runner said it had stopped, ended so. */
const CANCELLED_GONE: Failure = {
  title: "Cancelled",
  why: "This job was told to stop, and its machine ended before it said it had, so its last steps may not have run.",
  cancelled: true,
};

/** Why a job cancelled before it started ended so, when whoever ended it gave no reason of its own. */
const CANCELLED_UNSTARTED: Failure = {
  title: "Not started",
  why: "This job was cancelled before it started, so none of it ran.",
  cancelled: true,
};

/** Text only people read (a title, a name): cut to MAX_NAME, never a reason to refuse a run. */
const clip = (text: string): string => text.slice(0, MAX_NAME);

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

/** A report's outputs: strings, at most MAX_OUTPUTS in all. */
function outputsOf(v: unknown): Plans.Outputs | undefined {
  if (v === undefined || v === null) return undefined;
  if (!isRecord(v)) return contract("outputs must be an object");
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(v)) {
    if (typeof value !== "string")
      return contract("output " + name + " must be a string");
    out[name] = value;
  }
  if (JSON.stringify(out).length > MAX_OUTPUTS)
    return contract(
      "a job's outputs are at most " + String(MAX_OUTPUTS) + " characters",
    );
  return out;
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
  const outputs = outputsOf(body.outputs);
  const cause = body.cause;
  if (
    cause !== undefined &&
    cause !== null &&
    (status !== "completed" || !CAUSES.includes(cause as Ci.Cause))
  )
    contract("cause comes with completed, and is one of " + CAUSES.join(", "));
  return {
    status: status as Ci.Status,
    ...(conclusion === undefined || conclusion === null
      ? {}
      : { conclusion: conclusion as Ci.Conclusion }),
    ...(startedAt === undefined ? {} : { startedAt }),
    ...(completedAt === undefined ? {} : { completedAt }),
    ...(steps === undefined ? {} : { steps: (steps as unknown[]).map(stepOf) }),
    ...(annotations.length === 0 ? {} : { annotations }),
    ...(outputs === undefined ? {} : { outputs }),
    ...(cause === undefined || cause === null
      ? {}
      : { cause: cause as Ci.Cause }),
  };
}

/**
 * Whether `report` changes nothing `job` holds: the same state and steps, nothing to add. A running
 * job's report said again (every 30 s, so githost knows it's there) is one, and writes nothing here
 * (MECHANISMS.md §7: steps are written when a step changes); that it was heard from is written at most
 * once in 5 minutes (ci-plans-sql.ts).
 */
function unchanged(job: Ci.CheckVal, report: Ci.JobReport): boolean {
  return (
    report.status === job.status &&
    report.status !== "completed" &&
    report.annotations === undefined &&
    report.outputs === undefined &&
    (report.startedAt ?? job.startedAt) === job.startedAt &&
    (report.steps === undefined ||
      JSON.stringify(report.steps) === JSON.stringify(job.steps))
  );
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
 * attempt, as it's registered or held.
 */
function recordRequested(
  context: Repo.Context,
  run: Ci.RunVal,
  now: number,
  asks?: ApprovalAsk,
): void {
  recordRun(context, "runs.requested", run, run.triggeringActor, now, asks);
}

/** Whom a run that waits for approval tells of it, or of its approval, and what it's shown as. */
interface ApprovalAsk {
  readonly approvers: readonly Repo.AccountId[];
  /** The pull request whose run it is, where it's approved; null for a run of no pull request. */
  readonly pull: number | null;
  readonly title: string;
}

/** An event of run `run` as it stands, by `actor`, in its caller's transaction. */
function recordRun(
  context: Repo.Context,
  type: "runs.requested" | "runs.approved",
  run: Ci.RunVal,
  actor: Repo.Actor,
  now: number,
  asks?: ApprovalAsk,
): void {
  const by = CiRunsSql.selectBy(context.sql, context.entity.repoId, run.runId);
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
        ...(asks === undefined || asks.approvers.length === 0
          ? {}
          : {
              tell: asks.approvers.map((accountId) => ({
                accountId,
                reason: "approval_requested" as const,
                // Whoever started it by hand is told that it waits: its page is where it goes on.
                ...(type === "runs.requested" ? { mine: true } : {}),
              })),
              pull: asks.pull,
              title: asks.title,
              workflow: run.workflowPath,
            }),
      },
    },
    now,
    by,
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
  const by = CiRunsSql.selectBy(context.sql, context.entity.repoId, run.runId);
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
    by,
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
    by,
  );
}

/** What a run that failed adds to its `runs.completed` payload: whom it tells, and its title. */
type FailedTell =
  | {
      readonly tell: readonly {
        readonly accountId: number;
        readonly reason: "ci_activity";
        readonly mine: true;
      }[];
      readonly title: string;
    }
  | Readonly<Record<string, never>>;

/**
 * Whom a finished run tells that it failed or timed out (notifications' ci_activity), as GitHub's
 * Actions notifications do: only whoever triggered it (a re-run's, whoever re-ran it), though
 * they're its actor. With GitHub's title, its head branch's even for a pull's run. Nothing for any
 * other conclusion.
 */
function failedTell(
  run: Ci.RunVal,
  conclusion: Ci.Conclusion | null,
): FailedTell {
  if (conclusion !== "failure" && conclusion !== "timed_out") return {};
  const on =
    run.headBranch !== null
      ? run.headBranch + " branch"
      : run.headOid.slice(0, 7);
  return {
    tell: [
      {
        accountId: run.triggeringActor.accountId,
        reason: "ci_activity",
        mine: true,
      },
    ],
    title: run.workflowName + " workflow run failed for " + on,
  };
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
  said?: Failure,
): Ci.CheckVal {
  const { context } = access;
  const { sql } = context;
  const repoId = context.entity.repoId;
  const runId = run.runId;
  const jobId = before.checkId;
  const completed = report.status === "completed";
  // A job that never started has no start time, as GitHub leaves it: only a job running now gets one.
  const started =
    report.startedAt ??
    before.startedAt ??
    (report.status === "in_progress" ? now : null);
  // Ending for a reason of its own, it says why on its check run, as the person reads it: the caller's
  // words, the runner's (its failure annotation, with a cause), or, ending before it started, that its
  // run was stopped first. A job's runner writes no output of its own, so nothing is overwritten.
  const unstarted = completed && started === null;
  const output = !completed
    ? undefined
    : (said ??
      (report.cause === undefined ? undefined : causeSaid(report)) ??
      (unstarted && report.conclusion === "cancelled"
        ? CANCELLED_UNSTARTED
        : undefined));
  const cause = completed ? (said?.cause ?? report.cause) : undefined;
  const after = CiRunsSql.updateJob(
    sql,
    repoId,
    before,
    {
      status: report.status,
      conclusion: completed ? (report.conclusion ?? "failure") : null,
      steps: completed
        ? closedSteps(
            report.steps ?? before.steps,
            report.conclusion ?? "failure",
            report.completedAt ?? now,
          )
        : (report.steps ?? before.steps),
      startedAt: started,
      completedAt: completed ? (report.completedAt ?? now) : null,
      ...(output === undefined
        ? {}
        : {
            output: {
              title: clip(output.title),
              summary: output.why.slice(0, MAX_REASON),
            },
          }),
      ...(cause === undefined ? {} : { cause }),
    },
    now,
  );
  // Its run goes on, and its container, if it has one, is stopped.
  if (completed) CiPlansSql.setOver(sql, jobId, now);
  // The job is its check run: its annotations are the check's, kept as far as a check keeps them.
  if (report.annotations !== undefined)
    CiSql.appendAnnotations(sql, jobId, report.annotations, now);
  // Who asked for this attempt: the re-runner on a re-run, as GitHub's sender.
  const actor = run.triggeringActor;
  const by = CiRunsSql.selectBy(sql, context.entity.repoId, runId);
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
      by,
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
        by,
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
          payload:
            state.status === "completed"
              ? { ...payload, ...failedTell(run, state.conclusion) }
              : payload,
        },
        now,
        by,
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
          by,
        );
    }
  }
  return after;
}

/**
 * A job's steps once it's over, so none reads as still going or still to come, whoever ended it: its
 * runner, which closes them all unless it got stuck, or githost, when its machine went or never
 * answered. The one that was running ended as the job did; those after it never ran, and are skipped,
 * or cancelled with a cancelled job, as the runner's own end leaves them (crates/runner job.rs `finish`).
 */
function closedSteps(
  steps: readonly Ci.Step[],
  conclusion: Ci.Conclusion,
  at: number,
): readonly Ci.Step[] {
  const ran =
    conclusion === "success" || conclusion === "cancelled"
      ? conclusion
      : "failure";
  const unrun = conclusion === "cancelled" ? "cancelled" : "skipped";
  return steps.map((s) => {
    if (s.status === "completed") return s;
    return s.status === "in_progress"
      ? { ...s, status: "completed", conclusion: ran, completedAt: at }
      : { ...s, status: "completed", conclusion: unrun };
  });
}

/** What a runner's report that ends with a cause says: its failure annotation, as the check run's words. */
function causeSaid(report: Ci.JobReport): Failure | undefined {
  const a = report.annotations?.find((x) => x.level === "failure");
  return a === undefined
    ? undefined
    : { title: a.title ?? "Failed", why: a.message, cause: report.cause };
}

/** Why a job ended as Actions shows it: an annotation on the workflow, as GitHub's own are. */
function reasonAnnotation(failure: Failure): Ci.AnnotationWrite {
  return {
    path: ".github",
    startLine: 1,
    endLine: 1,
    level: "failure",
    title: failure.title,
    message: failure.why.slice(0, MAX_REASON),
  };
}

/** Job `job` of `run` ends failed, or cancelled, saying why, in its caller's transaction. */
function failJob(
  access: Repo.ContextAccess,
  job: Ci.CheckVal,
  run: Ci.RunVal,
  failure: Failure,
  now: number,
): void {
  writeJob(
    access,
    job,
    run,
    {
      status: "completed",
      conclusion: failure.cancelled === true ? "cancelled" : "failure",
      completedAt: now,
      annotations: [reasonAnnotation(failure)],
    },
    now,
    failure,
  );
}

/**
 * Run `runId` ends failed, saying why, in its caller's transaction: each of its attempt's jobs that
 * isn't over. A run whose file makes no jobs gets one, so there is somewhere to say it.
 */
function failRun(
  access: Repo.ContextAccess,
  runId: number,
  failure: Failure,
  now: number,
): void {
  const { context } = access;
  const { sql } = context;
  const { repoId } = context.entity;
  const run = CiRunsSql.selectRun(sql, repoId, runId);
  if (run === undefined || run.status === "completed") return;
  const jobs = CiRunsSql.selectJobs(
    sql,
    repoId,
    runId,
    run.attempt,
    0,
    MAX_JOBS,
  );
  if (jobs.length === 0) {
    const job = CiSql.insertCheck(
      sql,
      repoId,
      {
        kind: "job",
        headOid: run.headOid,
        headBranch: run.headBranch,
        name: failure.title,
        creator: run.triggeringActor,
        status: "queued",
        conclusion: null,
        detailsUrl: null,
        externalId: null,
        startedAt: null,
        completedAt: null,
        output: null,
        job: {
          runId,
          suiteId: run.suiteId,
          attempt: run.attempt,
          key: WORKFLOW_JOB,
          needs: [],
          perms: null,
        },
      },
      now,
    );
    recordQueued(context, run, job, now);
    jobs.push(job);
  }
  for (const job of jobs)
    if (job.status !== "completed")
      failJob(
        access,
        job,
        CiRunsSql.selectRun(sql, repoId, runId) ?? run,
        failure,
        now,
      );
}

/**
 * A running job's report, in one transaction: the job, its outputs once it's over, its rank at its
 * head, its events, its run's rollup and the run's events, and the merge aspects told when what
 * counts at the head moved. Whether it's to stop.
 */
function reportJob(
  access: Repo.ContextAccess,
  jobId: number,
  report: Ci.JobReport,
  now: number,
): Ci.JobAnswer {
  const { context } = access;
  const { sql } = context;
  const { repoId } = context.entity;
  return context.storage.transactionSync(() => {
    const before = CiRunsSql.selectJob(sql, repoId, jobId) ?? notFound(jobId);
    const runId = before.runId ?? notFound(jobId);
    const run = CiRunsSql.selectRun(sql, repoId, runId) ?? notFound(jobId);
    if (before.attempt !== run.attempt || before.status === "completed")
      return { cancel: true };
    const asked =
      run.cancelRequested ||
      (CiPlansSql.selectJob(sql, jobId)?.cancelAt ?? null) !== null;
    // Its machine going while it was being stopped is the stop, not a machine lost.
    if (asked && report.cause === "machine-lost") {
      failJob(access, before, run, CANCELLED_GONE, now);
      return { cancel: true };
    }
    const outputs = report.status === "completed" ? report.outputs : undefined;
    if (
      outputs !== undefined &&
      JSON.stringify(outputs).length +
        CiPlansSql.outputsBesides(sql, runId, jobId, run.attempt) >
        MAX_RUN_OUTPUTS
    ) {
      failJob(
        access,
        before,
        run,
        {
          title: "Too many outputs",
          why:
            "With this job's, its run's job outputs pass " +
            String(MAX_RUN_OUTPUTS) +
            " characters, the most a run keeps. Pass large results between jobs as artifacts.",
        },
        now,
      );
      return { cancel: false };
    }
    if (outputs !== undefined) CiPlansSql.setOutputs(sql, jobId, outputs);
    if (!unchanged(before, report)) writeJob(access, before, run, report, now);
    return { cancel: asked };
  });
}

export type { Failure };
export {
  CAUSES,
  CONCLUSIONS,
  DEFAULT_JOB_PERMS,
  MAX_JOBS,
  MAX_STEPS,
  WORKFLOW_JOB,
  clip,
  failJob,
  reasonAnnotation,
  failRun,
  parseJobReport,
  recordQueued,
  recordRequested,
  recordRun,
  rollup,
  reportJob,
  writeJob,
};
