// A CI job an agent set going ends with the agent's stop. Nothing is told of a stop: the agent's home
// is asked (can.ts cutOffAgent) before the job starts, and each time its runner reports, which a
// running job does every 30 seconds. So a job ends within one report of the stop, and the pump stops
// its container at once: it isn't given the minutes a person's cancel gives its `always()` steps.
import { cutOffAgent } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Ci from "./ci.ts";
import * as CiJobsOps from "./ci-jobs-ops.ts";
import { messageOf } from "./ci-retry.ts";
import * as CiRunsSql from "./ci-runs-sql.ts";

/** How long a job goes on while its agent's home can't say whether it was stopped. */
const UNSURE_MS = 5 * 60_000;

/** Since when each Repo's jobs' agents' homes haven't answered, by its state. */
const unsureBy = new WeakMap<object, Map<number, number>>();

/** Job `jobId` and its run, while it isn't over. */
function liveJob(
  context: Repo.Context,
  jobId: number,
): { readonly check: Ci.CheckVal; readonly run: Ci.RunVal } | undefined {
  const { sql, entity } = context;
  const check = CiRunsSql.selectJob(sql, entity.repoId, jobId);
  if (check === undefined || check.runId === null) return undefined;
  const run = CiRunsSql.selectRun(sql, entity.repoId, check.runId);
  return run === undefined ||
    check.status === "completed" ||
    check.attempt !== run.attempt
    ? undefined
    : { check, run };
}

/**
 * Why job `jobId` isn't to run: the agent that set its run going was stopped since, as a sentence with
 * no full stop. Undefined while it may. Throws when the agent's home can't say (1).
 */
async function cutOff(
  access: Repo.ContextAccess,
  jobId: number,
): Promise<string | undefined> {
  const { context } = access;
  const run = liveJob(context, jobId)?.run;
  const live =
    run === undefined
      ? undefined
      : CiRunsSql.jobLive(context.sql, run.runId, jobId, run.attempt);
  if (live === undefined) return undefined;
  try {
    return await cutOffAgent(access, live);
  } catch (error) {
    throw new Error(
      "whether the agent that started this run may go on: " + messageOf(error),
      { cause: error },
    );
  }
}

/**
 * A running job just reported: whether it ended here, because its agent was stopped (≤ 1). While the
 * agent's home can't say, it goes on for UNSURE_MS, then ends, so a home that's away doesn't keep a
 * stopped agent's job going.
 */
async function endIfCutOff(
  access: Repo.ContextAccess,
  jobId: number,
  now: number,
): Promise<boolean> {
  const { context } = access;
  const unsure = unsureBy.get(context.state) ?? new Map<number, number>();
  unsureBy.set(context.state, unsure);
  let why: string | undefined;
  try {
    why = await cutOff(access, jobId);
    unsure.delete(jobId);
  } catch (error) {
    const since = unsure.get(jobId) ?? now;
    unsure.set(jobId, since);
    console.error(`ci: job ${String(jobId)}: ${messageOf(error)}`);
    if (now - since < UNSURE_MS) return false;
    unsure.delete(jobId);
    why =
      "For 5 minutes githost couldn't learn whether the agent that started this run was stopped";
  }
  if (why === undefined) return false;
  const reason =
    why +
    ", so this job was cancelled. Someone who may write here can re-run it.";
  return context.storage.transactionSync(() => {
    // Read again after the ask: a job that ended meanwhile keeps its own end.
    const found = liveJob(context, jobId);
    if (found === undefined) return true;
    CiJobsOps.failJob(
      access,
      found.check,
      found.run,
      { title: "Stopped", why: reason, cancelled: true },
      now,
    );
    return true;
  });
}

export { UNSURE_MS, cutOff, endIfCutOff, liveJob };
