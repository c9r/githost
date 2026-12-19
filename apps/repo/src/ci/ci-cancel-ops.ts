// Stopping jobs, whoever asks: a person, a newer run or job of its concurrency group, its matrix, or
// a merge group that went. One that never reported ends here, with nothing of it having run. One
// that's running is told to stop, so its `always()` steps still run: it hears so in its next report's
// answer, and sooner from the pump (ci-pump-ops.ts), which ends it itself if it doesn't.
// Every function runs in its caller's transaction and makes no subrequest.
import type * as Repo from "../repo/repo.ts";
import type * as Ci from "./ci.ts";
import * as CiJobsOps from "./ci-jobs-ops.ts";
import * as CiPlansSql from "./ci-plans-sql.ts";
import * as CiRunsSql from "./ci-runs-sql.ts";
import * as CiSql from "./ci-sql.ts";

/**
 * Stop `job` of run `runId`, unless it's over, saying `why` where the stop has a reason of its own (a
 * concurrency group's): on its check run, as its output when it never started, and as an annotation.
 */
function cancelJob(
  access: Repo.ContextAccess,
  runId: number,
  job: Ci.CheckVal,
  now: number,
  why?: CiJobsOps.Failure,
): void {
  const { sql, entity } = access.context;
  if (job.status === "completed") return;
  if (CiPlansSql.selectJob(sql, job.checkId)?.phase === "running") {
    CiPlansSql.setCancel(sql, job.checkId, now);
    CiPlansSql.armPump(sql, now);
    // Its runner ends it; the reason is on its check run now, as GitHub's annotation is.
    if (why !== undefined)
      CiSql.appendAnnotations(
        sql,
        job.checkId,
        [CiJobsOps.reasonAnnotation(why)],
        now,
      );
    return;
  }
  // Read again: a job ended before it in this transaction may have moved the run.
  const run = CiRunsSql.selectRun(sql, entity.repoId, runId);
  if (run === undefined || run.attempt !== job.attempt) return;
  if (why !== undefined) {
    CiJobsOps.failJob(access, job, run, { ...why, cancelled: true }, now);
    return;
  }
  CiJobsOps.writeJob(
    access,
    job,
    run,
    { status: "completed", conclusion: "cancelled", completedAt: now },
    now,
  );
}

/**
 * Stop run `runId`, unless it's over: nothing more of it starts, and what runs is told to stop.
 * `why` is kept with it, so its page can say who or what canceled it; `said` is what each stopped
 * job's check run says, where GitHub has words for it (a concurrency group's).
 */
function cancelRun(
  access: Repo.ContextAccess,
  runId: number,
  now: number,
  why: Ci.CancelWhy,
  said?: CiJobsOps.Failure,
): void {
  const { sql, entity } = access.context;
  const run = CiRunsSql.selectRun(sql, entity.repoId, runId);
  if (run === undefined || run.status === "completed") return;
  CiRunsSql.requestCancel(sql, runId, now, why);
  for (const job of CiRunsSql.selectJobs(
    sql,
    entity.repoId,
    runId,
    run.attempt,
    0,
    CiJobsOps.MAX_JOBS,
  ))
    cancelJob(access, runId, job, now, said);
  CiPlansSql.releaseRun(sql, runId);
  CiPlansSql.armStep(sql, runId, now);
}

export { cancelJob, cancelRun };
