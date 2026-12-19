// The repository's jobs in flight (ci/pump, one queued for the repository): each has a container of
// its own, and this starts them, watches them and stops them, a few at a time. A pump:
//
//   1. ends what's past a limit: a job not heard from, one whose container never came, one told to
//      stop that didn't;
//   2. stops the containers of jobs that are over, and tells the runners of those that should stop;
//   3. says which jobs hold a place and which want one, in one call to the payer's Tenant, which
//      answers who may start. A job keeps its place until its container is stopped;
//   4. starts the jobs that have a place, each handed what it's given as it's sent: its secrets are
//      opened here and nowhere else, and never queued or stored; its keys' object is told which saved
//      keys it may use, and answers their stand-ins, never a key. A stop ends those first.
//      One an agent set going is asked about first, so stopping an agent keeps secrets from every job
//      of its that hasn't started (ci-stop-ops.ts; one that's running ends at its next report).
//
// Two promises the engine's JobDomain relies on (apps/engine/src/job-domain.ts): a job that's over is
// always stopped, whoever said it was over; and it's never sent again. Pumps run one at a time, so a
// stop always follows the start it's for.
//
// Nothing here throws, as in ci-step-ops.ts: a call that fails is made again later.
import { capPerms } from "@githost/lib/claims";
import type * as Plan from "@githost/engine/plan";
import type * as Keys from "../keys/keys.ts";
import type * as Jobs from "../repo/jobs-port.ts";
import { mintJobClaims } from "../repo/mint.ts";
import type * as Repo from "../repo/repo.ts";
import * as KeysClient from "../keys/keys-client.ts";
import * as KeysTold from "../keys/keys-told.ts";
import * as MergeQueueOps from "../merge-queue/merge-queue-ops.ts";
import * as CiJobsOps from "./ci-jobs-ops.ts";
import type * as Plans from "./ci-plans.ts";
import * as CiPlansSql from "./ci-plans-sql.ts";
import { messageOf, retryDelay } from "./ci-retry.ts";
import * as CiRunsSql from "./ci-runs-sql.ts";
import * as CiSecretsOps from "./ci-secrets-ops.ts";
import * as CiStopOps from "./ci-stop-ops.ts";
import * as CiSql from "./ci-sql.ts";

/**
 * Most starts a pump makes, and most stops and cancels together: as many as keep PUMP_COST within the
 * Repo's alarm budget (routes.ts ALARM_BUDGETS; alarms.test.ts), or the drain never runs the pump.
 */
const STARTS = 3;
const STOPS = 3;
/** A pump's most calls: the Tenant's; a start's three (the agent's home, its keys, its container); a stop's two. */
const PUMP_COST = 1 + 3 * STARTS + 2 * STOPS;
/** The most jobs past a limit one pump ends. */
const TROUBLES = 16;
/** Most jobs of one repository that hold or ask for a place: what one ask may name (places-ops). */
const MAX_ACTIVE = 1500;
const MAX_WANTS = 256;

/** A running job reports every 30 s, written down every 5 minutes: not heard from in this long, it's gone. */
const SILENT_MS = 15 * 60_000;
/** A job whose container couldn't be started in this long fails. */
const NEVER_MS = 6 * 3600_000;
/** A job whose runner took it this long ago and never reported. */
const MUTE_MS = 10 * 60_000;
/** How long a job told to stop has for its `always()` steps (GitHub's 5 minutes), and to say so. */
const STUBBORN_MS = 6 * 60_000;
/** A container that can't be stopped has stopped itself by now (the engine's JOB_LIMIT_MS, and more). */
const STOPPED_MS = 7 * 3600_000;
/** Asked again this long after a start was taken, unless the job reported: its object may have lost it. */
const RESEND_MS = 2 * 60_000;
/** While jobs are in flight the pump looks at least this often, which renews their places. */
const LOOK_MS = 5 * 60_000;
/** The Tenant couldn't be asked: when it's asked again. */
const ASK_AGAIN_MS = 60_000;

const LOST: CiJobsOps.Failure = {
  title: "The runner stopped answering",
  why: "Nothing was heard from this job for 15 minutes, so it ended failed. Re-run it to try again.",
  cause: "machine-lost",
};
const UNCONFIRMED: CiJobsOps.Failure = {
  title: "The stop wasn't confirmed",
  why: "This job was told to stop and its machine never said it had, so it ended cancelled.",
  cancelled: true,
  cause: "stop-unconfirmed",
};
/** Nothing was asked for a machine yet when `sentAt` is null: it was never ready to have one. */
const never = (
  sentAt: number | null,
  error: string | null,
): CiJobsOps.Failure => ({
  title: "Not started",
  why:
    (sentAt === null
      ? "githost couldn't get this job ready to start in 6 hours"
      : "No machine could be started for this job in 6 hours") +
    (error === null ? "." : " (last: " + error + ")."),
  cause: "no-machine",
});
const MUTE: CiJobsOps.Failure = {
  title: "The runner never reported",
  why: "A machine took this job and nothing was heard from it, so it ended failed. Re-run it to try again.",
  cause: "never-taken",
};

async function pump(context: Repo.Context, now: number): Promise<void> {
  const { sql, storage, ports, entity } = context;
  const { repoId } = entity;
  // Arming replaces the one waiting, but not one that was held: that one ends here if another is due.
  const armed = CiPlansSql.selectPumpDue(sql);
  if (armed !== null && armed > now) return;
  storage.transactionSync(() => {
    CiPlansSql.disarmPump(sql);
    endTroubled(context, now);
  });

  const stops = CiPlansSql.selectDue(sql, "stopping", now, STOPS);
  const cancels = CiPlansSql.selectUntold(sql, STOPS - stops.length);
  await Promise.all([
    ...stops.map((job) => stop(context, job, now)),
    ...cancels.map(async (job) => {
      await ports.jobs.cancel(repoId, job.jobId);
      CiPlansSql.setCancelSent(sql, job.jobId, now);
    }),
  ]);

  const asked = await askForPlaces(context, now);
  const starts = CiPlansSql.selectDue(sql, "starting", now, STARTS);
  await Promise.all(starts.map((job) => start(context, job, now)));

  storage.transactionSync(() => {
    const next = CiPlansSql.selectNext(sql);
    const at: number[] = [];
    if (next.active) at.push(now + LOOK_MS);
    if (next.due !== null) at.push(next.due);
    if (next.untold) at.push(now);
    if (next.cancelAt !== null) at.push(next.cancelAt + STUBBORN_MS);
    if (!asked) at.push(now + ASK_AGAIN_MS);
    // At once when there's more than one pump does, but never for a time that has passed.
    if (at.length > 0) CiPlansSql.armPump(sql, Math.max(now, Math.min(...at)));
  });
}

const accessOf = (context: Repo.Context): Repo.ContextAccess => ({
  context,
  claims: undefined,
  iss: undefined,
});

/** Job `jobId` ends failed, if it isn't over. In the caller's transaction. */
function fail(
  context: Repo.Context,
  jobId: number,
  failure: CiJobsOps.Failure,
  now: number,
): void {
  const found = CiStopOps.liveJob(context, jobId);
  if (found !== undefined)
    CiJobsOps.failJob(accessOf(context), found.check, found.run, failure, now);
}

/** Jobs past a limit end, in the caller's transaction: what they hold is stopped as any job's is. */
function endTroubled(context: Repo.Context, now: number): void {
  const { sql } = context;
  const at: CiPlansSql.Limits = {
    silent: now - SILENT_MS,
    never: now - NEVER_MS,
    stubborn: now - STUBBORN_MS,
  };
  for (const { jobId, what } of CiPlansSql.selectTrouble(sql, at, TROUBLES)) {
    if (what === "silent") fail(context, jobId, LOST, now);
    else if (what === "never") {
      const job = CiPlansSql.selectJob(sql, jobId);
      fail(context, jobId, never(job?.sentAt ?? null, job?.error ?? null), now);
    } else fail(context, jobId, UNCONFIRMED, now);
    // One whose check run is over already, however that came about, isn't in flight.
    CiPlansSql.setOver(sql, jobId, now);
  }
}

/** A job that's over: its container is stopped, and its place is free once it is. */
async function stop(
  context: Repo.Context,
  job: Plans.Job,
  now: number,
): Promise<void> {
  const { sql, ports, entity } = context;
  // Its keys first, so its next use fails even while its container is still being stopped; but each by
  // itself: keys that can't be ended never hold up the stop. Once the container is stopped nothing can use
  // them, and their end time (STOPPED_MS) bounds them anyway.
  const ended = await (async () =>
    KeysClient.endJob(
      await KeysTold.accessOf(context),
      { repoId: entity.repoId },
      job.jobId,
    ))().then(
    () => null,
    (error: unknown) => error,
  );
  if (ended !== null)
    console.error(`ci: keys of job ${String(job.jobId)}: ${messageOf(ended)}`);
  try {
    await ports.jobs.stop(entity.repoId, job.jobId);
  } catch (error) {
    if (now - (job.placedAt ?? 0) < STOPPED_MS) {
      CiPlansSql.setRetry(
        sql,
        job.jobId,
        now + retryDelay(job.tries + 1),
        messageOf(error),
      );
      return;
    }
  }
  CiPlansSql.setStopped(sql, job.jobId);
}

/**
 * One ask of the payer's Tenant: every job here that holds a place, and those that want one. It
 * renews, gives back and takes at once. Whether it was answered, or had nothing to ask.
 */
async function askForPlaces(
  context: Repo.Context,
  now: number,
): Promise<boolean> {
  const { sql, storage, ports, entity } = context;
  const holds = CiPlansSql.selectHolding(sql, MAX_ACTIVE).map(String);
  const wants = CiPlansSql.selectWanting(
    sql,
    Math.min(MAX_WANTS, MAX_ACTIVE - holds.length),
  ).map(String);
  const any = holds.length + wants.length > 0;
  // With none, it's told so once: what they held is given back.
  if (!any && !CiPlansSql.selectTold(sql)) return true;
  try {
    const { granted } = await ports.tenant.places(entity.tenantId, {
      kind: "job",
      holder: String(entity.repoId),
      holds,
      wants,
    });
    storage.transactionSync(() => {
      for (const name of granted) CiPlansSql.setPlaced(sql, Number(name), now);
      CiPlansSql.setTold(sql, any);
      // A merge group's check timeout begins when its jobs get their places (checksDue).
      MergeQueueOps.jobsPlaced(
        { context, claims: undefined, iss: undefined },
        CiSql.headsOf(sql, granted.map(Number)),
        now,
      );
    });
    return true;
  } catch (error) {
    console.error(
      `ci: places for r${String(entity.repoId)}: ${messageOf(error)}`,
    );
    return false;
  }
}

/** Ask for a job's container, and give it the job. Asked again, it's the same start. */
async function start(
  context: Repo.Context,
  job: Plans.Job,
  now: number,
): Promise<void> {
  const { sql, storage, ports } = context;
  let sent: Jobs.Started;
  try {
    // Throws when the agent's home can't say, and is asked again, so the job neither starts nor ends.
    const why = await CiStopOps.cutOff(accessOf(context), job.jobId);
    // Looked at again after that: what's over is never sent, nor ended twice.
    if (CiPlansSql.selectJob(sql, job.jobId)?.phase !== "starting") return;
    if (why !== undefined) {
      storage.transactionSync(() => {
        fail(
          context,
          job.jobId,
          {
            title: "Not started",
            why:
              why +
              ", so this job was cancelled before it was given any secrets. Someone who may write here can re-run it.",
            cancelled: true,
          },
          now,
        );
      });
      return;
    }
    const req = await jobFor(context, job, now);
    // Ended while its secrets were opened: what's over is never sent.
    if (CiPlansSql.selectJob(sql, job.jobId)?.phase !== "starting") return;
    if (req === undefined) {
      storage.transactionSync(() => {
        fail(
          context,
          job.jobId,
          { title: "Not started", why: "Its run is gone" },
          now,
        );
        CiPlansSql.setOver(sql, job.jobId, now);
      });
      return;
    }
    // Before the call: whatever comes of it, there may be a container to stop.
    CiPlansSql.setSent(sql, job.jobId, now, now + RESEND_MS);
    sent = await ports.jobs.start(req);
  } catch (error) {
    sent = { kind: "retry", error: messageOf(error) };
  }
  switch (sent.kind) {
    case "taken":
      if (sent.handed && now - (job.sentAt ?? now) > MUTE_MS)
        storage.transactionSync(() => {
          // Not one that reported while this was asked.
          if (CiPlansSql.selectJob(sql, job.jobId)?.phase === "starting")
            fail(context, job.jobId, MUTE, now);
        });
      return;
    case "refused": {
      const why = sent.error;
      storage.transactionSync(() => {
        fail(context, job.jobId, { title: "The runner refused it", why }, now);
      });
      return;
    }
    case "retry":
      CiPlansSql.setRetry(
        sql,
        job.jobId,
        now + retryDelay(job.tries + 1),
        sent.error,
      );
  }
}

/**
 * The job as its runner takes it, with the secrets it names and no others, its own token, and the saved keys
 * it may use until its container has surely stopped (STOPPED_MS), unless a stop ends them first.
 */
async function jobFor(
  context: Repo.Context,
  job: Plans.Job,
  now: number,
): Promise<Jobs.Job | undefined> {
  const { sql, entity, env } = context;
  const plan = CiPlansSql.selectRun(sql, job.runId);
  const found = CiStopOps.liveJob(context, job.jobId);
  if (plan === undefined || found === undefined) return undefined;
  const { check, run } = found;
  const repo: Plan.Json | undefined = plan.github["repository"];
  const secrets = plan.trusted
    ? await CiSecretsOps.secretsFor(context, job.secrets)
    : {};
  // A fork's run gets no key, as it gets no secret.
  const keys: Keys.JobAnswer = plan.trusted
    ? await KeysClient.startJob(
        await KeysTold.accessOf(context),
        { repoId: entity.repoId },
        job.jobId,
        {
          names: job.secrets === "all" ? null : job.secrets,
          secrets: Object.keys(secrets),
          endsAt: now + STOPPED_MS,
        },
      )
    : { keys: [], shadowed: [] };
  return {
    repoId: String(entity.repoId),
    jobId: job.jobId,
    repo: typeof repo === "string" ? repo : "",
    sha: run.headOid,
    branch: plan.branch,
    workflow: { path: plan.path, source: plan.source },
    job: job.fileId,
    key: check.key ?? "",
    name: check.name,
    matrix: job.matrix,
    strategy: job.strategy,
    needs: job.needs,
    github: plan.github,
    inputs: plan.inputs,
    vars: CiSecretsOps.varsOf(context),
    secrets,
    allSecrets: job.secrets === "all",
    instance: job.instance,
    keys: keys.keys,
    shadowed: keys.shadowed,
    everyKey: plan.trusted && job.secrets === "all",
    githubToken: await mintJobClaims(env.SERVICE_KEYS, {
      repoId: entity.repoId,
      run: run.runId,
      job: job.jobId,
      attempt: run.attempt,
      perms:
        CiRunsSql.selectJobPerms(sql, job.jobId) ??
        capPerms(CiJobsOps.DEFAULT_JOB_PERMS),
    }),
  };
}

export {
  LOOK_MS,
  MUTE_MS,
  PUMP_COST,
  RESEND_MS,
  SILENT_MS,
  STARTS,
  STOPS,
  STUBBORN_MS,
  pump,
};
