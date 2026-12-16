// A run's next step (ci/step, one queued per run): which of its jobs go next. Queued whenever
// something of the run changed: it was registered, a job of it ended, its concurrency group let it
// go, it was cancelled. The planner reads the workflow file again with the run's jobs as they stand
// (the engine's /plan/step, one call) and says which are ready, which end without running, which
// matrices can be worked out now, and which to stop; it's applied here in one transaction. A job
// that's ready waits for its own concurrency group, then for a place (ci-pump-ops.ts).
//
// Nothing here throws: a message that throws is held, and holds up everything queued behind it. A
// call that fails is made again later, and a run whose steps can't be made for hours ends failed.
import { capPerms } from "@githost/lib/claims";
import type * as Plan from "@githost/engine/plan";
import type * as Repo from "../repo/repo.ts";
import type * as Ci from "./ci.ts";
import * as CiCancelOps from "./ci-cancel-ops.ts";
import * as CiConcurrencyOps from "./ci-concurrency-ops.ts";
import * as CiJobsOps from "./ci-jobs-ops.ts";
import type * as Plans from "./ci-plans.ts";
import * as CiPlansSql from "./ci-plans-sql.ts";
import { messageOf, readOnly, retryDelay } from "./ci-retry.ts";
import * as CiRunsSql from "./ci-runs-sql.ts";
import * as CiSecretsOps from "./ci-secrets-ops.ts";
import * as CiSql from "./ci-sql.ts";

/** Tries before a run whose step can't be made ends failed: about six hours of them. */
const MAX_TRIES = 75;
/** A step's one call: the planner. */
const STEP_COST = 1;
const NOT_PLANNED = "githost couldn't work out what runs next";

/** A job's check run, with its plan. */
interface StepJob {
  readonly check: Ci.CheckVal;
  readonly plan: Plans.Job;
}

/** The run's jobs at its attempt, each with its plan. */
function jobsOf(
  sql: Repo.Context["sql"],
  repoId: number,
  runId: number,
  attempt: number,
): StepJob[] {
  const plans = new Map(
    CiPlansSql.selectJobs(sql, runId).map((p) => [p.jobId, p]),
  );
  return CiRunsSql.selectJobs(
    sql,
    repoId,
    runId,
    attempt,
    0,
    CiJobsOps.MAX_JOBS,
  ).flatMap((check) => {
    const plan = plans.get(check.checkId);
    return plan === undefined ? [] : [{ check, plan }];
  });
}

const stateOf = ({ check, plan }: StepJob): Plan.JobNow["state"] =>
  check.status === "completed"
    ? "done"
    : plan.phase === "waiting"
      ? "waiting"
      : "active";

/** Whether the planner could have anything to say: a job waits, or one failed and may stop others. */
const worthAsking = (jobs: readonly StepJob[]): boolean =>
  jobs.some(
    (j) =>
      stateOf(j) === "waiting" ||
      (j.check.status === "completed" &&
        j.check.conclusion !== "success" &&
        j.check.conclusion !== "skipped"),
  );

async function step(
  context: Repo.Context,
  message: CiPlansSql.StepMessage,
  now: number,
): Promise<void> {
  const { sql, storage, ports } = context;
  const { repoId } = context.entity;
  const { runId } = message;
  const access: Repo.ContextAccess = {
    context,
    claims: undefined,
    iss: undefined,
  };
  const asked = storage.transactionSync(() => {
    // First, since a run that's over has places to give back too.
    CiConcurrencyOps.release(access, runId, now);
    const plan = CiPlansSql.selectRun(sql, runId);
    if (plan === undefined) return undefined;
    const run = CiRunsSql.selectRun(sql, repoId, runId);
    if (run === undefined || run.status === "completed") {
      CiPlansSql.dropRun(sql, runId);
      return undefined;
    }
    if (plan.held || run.attempt !== plan.attempt) return undefined;
    const jobs = jobsOf(sql, repoId, runId, run.attempt);
    return worthAsking(jobs) ? { plan, run, jobs } : undefined;
  });
  if (asked === undefined) return;
  const { plan, run, jobs } = asked;
  try {
    const answer = await ports.planner.step({
      path: plan.path,
      source: plan.source,
      github: plan.github,
      inputs: plan.inputs,
      vars: CiSecretsOps.varsOf(context),
      cancelled: run.cancelRequested,
      jobs: jobs.map((j) => ({
        id: j.plan.fileId,
        key: j.check.key ?? "",
        matrix: j.plan.matrix,
        strategy: j.plan.strategy,
        late: j.plan.late,
        state: stateOf(j),
        conclusion: j.check.conclusion,
        continues: j.plan.continues,
        outputs: j.plan.outputs,
      })),
    });
    applyAnswer(access, plan, answer, Math.max(now, Date.now()));
  } catch (error) {
    const why = messageOf(error);
    console.error(`ci: run ${String(runId)}'s step: ${why}`);
    storage.transactionSync(() => {
      const tries = CiPlansSql.countTry(sql, runId);
      if (tries <= MAX_TRIES)
        CiPlansSql.armStep(sql, runId, now + retryDelay(tries));
      else CiJobsOps.failRun(access, runId, { title: NOT_PLANNED, why }, now);
    });
  }
}

/** What the planner answered, in one transaction: nothing of it lands if any of it can't. */
function applyAnswer(
  access: Repo.ContextAccess,
  plan: Plans.Run,
  answer: Plan.Planned<Plan.Stepped>,
  now: number,
): void {
  const { sql, storage, entity } = access.context;
  const { runId } = plan;
  storage.transactionSync(() => {
    const at = CiPlansSql.selectRun(sql, runId);
    const still = CiRunsSql.selectRun(sql, entity.repoId, runId);
    // Re-run or over meanwhile: what moved it queued another step.
    if (
      at === undefined ||
      still === undefined ||
      still.status === "completed" ||
      still.attempt !== plan.attempt
    )
      return;
    CiPlansSql.clearTries(sql, runId);
    if (answer.ok === undefined)
      CiJobsOps.failRun(
        access,
        runId,
        { title: NOT_PLANNED, why: answer.error },
        now,
      );
    else apply(access, at, answer.ok, now);
  });
}

/**
 * What the planner said, in the step's transaction. It was said of the jobs as they stood when it
 * was asked: one that has ended since stays as it is, and so does one whose run's cancel came since
 * (that queued another step).
 */
function apply(
  access: Repo.ContextAccess,
  plan: Plans.Run,
  s: Plan.Stepped,
  now: number,
): void {
  const { sql, entity } = access.context;
  const { repoId } = entity;
  const { runId, attempt } = plan;
  for (const e of s.expand) {
    const jobs = jobsOf(sql, repoId, runId, attempt);
    const late = jobs.find((j) => j.check.key === e.key);
    if (late !== undefined && stateOf(late) === "waiting")
      expand(access, plan, jobs, late, e.jobs, now);
  }
  const ids = new Map(
    jobsOf(sql, repoId, runId, attempt).map((j) => [
      j.check.key,
      j.check.checkId,
    ]),
  );
  /** Job `key` as it is now: one ended just above may have ended or stopped others. */
  const jobAt = (key: string): StepJob | undefined => {
    const id = ids.get(key);
    if (id === undefined) return undefined;
    const check = CiRunsSql.selectJob(sql, repoId, id);
    const its = CiPlansSql.selectJob(sql, id);
    return check === undefined || its === undefined
      ? undefined
      : { check, plan: its };
  };
  const runNow = (): Ci.RunVal | undefined =>
    CiRunsSql.selectRun(sql, repoId, runId);
  for (const e of s.end) {
    const job = jobAt(e.key);
    const run = runNow();
    if (job === undefined || run === undefined || stateOf(job) !== "waiting")
      continue;
    if (e.conclusion === "failure")
      CiJobsOps.failJob(
        access,
        job.check,
        run,
        { title: "Not started", why: e.error ?? "It can't run" },
        now,
      );
    else
      CiJobsOps.writeJob(
        access,
        job.check,
        run,
        { status: "completed", conclusion: e.conclusion, completedAt: now },
        now,
      );
  }
  for (const r of s.ready) {
    const job = jobAt(r.key);
    const run = runNow();
    if (
      job === undefined ||
      run === undefined ||
      run.cancelRequested ||
      stateOf(job) !== "waiting"
    )
      continue;
    const { checkId } = job.check;
    const g = r.concurrency;
    const wrong = g === undefined ? null : CiConcurrencyOps.wrongGroup(g);
    if (wrong !== null) {
      CiJobsOps.failJob(
        access,
        job.check,
        run,
        { title: "Not started", why: "jobs." + job.plan.fileId + "." + wrong },
        now,
      );
      continue;
    }
    const place =
      g === undefined || g.group.trim() === ""
        ? "running"
        : CiConcurrencyOps.acquire(
            access,
            { kind: "job", id: checkId },
            runId,
            g,
            now,
          );
    if (place === "cancelled") continue;
    CiPlansSql.setReady(
      sql,
      checkId,
      r,
      place === "running" ? "place" : "group",
    );
    if (place === "running") CiPlansSql.armPump(sql, now);
  }
  for (const key of s.cancel) {
    const job = jobAt(key);
    if (job !== undefined) CiCancelOps.cancelJob(access, runId, job.check, now);
  }
}

/**
 * A matrix that waited for an earlier job's outputs: its jobs take its place, the first of them as
 * the job that stood for them, and whatever needed it needs them all.
 */
function expand(
  access: Repo.ContextAccess,
  plan: Plans.Run,
  jobs: readonly StepJob[],
  late: StepJob,
  made: readonly Plan.Job[],
  now: number,
): void {
  const { context } = access;
  const { sql } = context;
  const { repoId } = context.entity;
  const run = CiRunsSql.selectRun(sql, repoId, plan.runId);
  const [first, ...rest] = made;
  if (run === undefined || first === undefined) return;
  const permsOf = (j: Plan.Job) => {
    const perms = capPerms(j.permissions);
    return plan.trusted ? perms : readOnly(perms);
  };
  const planOf = (j: Plan.Job, jobId: number): Plans.JobDef => ({
    jobId,
    runId: plan.runId,
    fileId: j.id,
    matrix: j.matrix,
    strategy: j.strategy,
    late: j.late,
    phase: "waiting",
    continues: false,
    outputs: {},
  });
  const lateKey = late.check.key ?? "";
  const { checkId } = late.check;
  CiSql.renameJob(
    sql,
    late.check,
    { key: first.key, name: CiJobsOps.clip(first.name) },
    now,
  );
  CiPlansSql.putJob(sql, planOf(first, checkId));
  for (const j of rest) {
    const job = CiSql.insertCheck(
      sql,
      repoId,
      {
        kind: "job",
        headOid: run.headOid,
        headBranch: run.headBranch,
        name: CiJobsOps.clip(j.name),
        creator: run.triggeringActor,
        status: "queued",
        conclusion: null,
        detailsUrl: null,
        externalId: null,
        startedAt: null,
        completedAt: null,
        output: null,
        job: {
          runId: run.runId,
          suiteId: run.suiteId,
          attempt: run.attempt,
          key: j.key,
          needs: late.check.needs,
          perms: permsOf(j),
        },
      },
      now,
    );
    CiPlansSql.putJob(sql, planOf(j, job.checkId));
    CiJobsOps.recordQueued(context, run, job, now);
  }
  const keys = made.map((j) => j.key);
  for (const j of jobs)
    if (j.check.needs.includes(lateKey))
      CiSql.setNeeds(
        sql,
        j.check.checkId,
        j.check.needs.flatMap((k) => (k === lateKey ? keys : [k])),
        now,
      );
}

export { MAX_TRIES, STEP_COST, step };
