// The ci aspect's plans (migrations/ci/0026-jobs-apart.sql), and the queued messages that go on with
// them: ci/step for a run and ci/pump for the repository. Only this module writes the tables. Every
// read is by primary key, one run's jobs (at most 256), or the jobs in flight.
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Plan from "@githost/engine/plan";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Plans from "./ci-plans.ts";

/** A recorded error's most characters. */
const MAX_ERROR = 500;
/**
 * How often hearing from a job is written down: it reports every 30 s, its log more. The pump ends a job
 * not heard from in 15 minutes by what's written, so one is given at least 10 minutes of silence.
 */
const SEEN_EVERY_MS = 5 * 60_000;

interface StepMessage {
  readonly type: "ci/step";
  readonly runId: number;
}
interface PumpMessage {
  readonly type: "ci/pump";
}

// ---- the messages ----

/** Queue run `runId`'s next step, in place of one waiting: it reads the run as it stands when it runs. */
function armStep(sql: SqlStorage, runId: number, due: number): void {
  QueueSql.replace<StepMessage>(
    sql,
    { type: "ci/step", runId },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: due },
  );
}

/** Queue the pump for `due`, unless it's queued for no later. */
function armPump(sql: SqlStorage, due: number): void {
  const armed = selectPumpDue(sql);
  if (armed !== null && armed <= due) return;
  sql.exec("UPDATE ci_pump SET due = ? WHERE id = 1", due);
  QueueSql.replace<PumpMessage>(
    sql,
    { type: "ci/pump" },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: due },
  );
}

const selectPumpDue = (sql: SqlStorage): number | null =>
  sql.exec<{ due: number | null }>("SELECT due FROM ci_pump WHERE id = 1").one()
    .due;

/** The queued pump has started: the next is armed afresh. */
function disarmPump(sql: SqlStorage): void {
  sql.exec("UPDATE ci_pump SET due = NULL WHERE id = 1");
}

/** Whether the Tenant was last told of any job here. */
const selectTold = (sql: SqlStorage): boolean =>
  sql.exec<{ told: number }>("SELECT told FROM ci_pump WHERE id = 1").one()
    .told !== 0;

function setTold(sql: SqlStorage, told: boolean): void {
  sql.exec("UPDATE ci_pump SET told = ? WHERE id = 1", told ? 1 : 0);
}

// ---- a run's plan ----

type RunRow = {
  readonly runId: number;
  readonly attempt: number;
  readonly path: string;
  readonly source: string;
  readonly github: string;
  readonly inputs: string;
  readonly branch: string | null;
  readonly trusted: number;
  readonly held: number;
  readonly tries: number;
};

/** The run's plan, in place of its last attempt's. */
function putRun(sql: SqlStorage, r: Omit<Plans.Run, "tries">): void {
  sql.exec(
    "INSERT OR REPLACE INTO ci_plans (run_id, attempt, path, source, github, inputs, branch, trusted, held) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    r.runId,
    r.attempt,
    r.path,
    r.source,
    JSON.stringify(r.github),
    JSON.stringify(r.inputs),
    r.branch,
    r.trusted ? 1 : 0,
    r.held ? 1 : 0,
  );
}

function selectRun(sql: SqlStorage, runId: number): Plans.Run | undefined {
  const row = sql
    .exec<RunRow>(
      "SELECT run_id AS runId, attempt, path, source, github, inputs, branch, trusted, held, tries " +
        "FROM ci_plans WHERE run_id = ?",
      runId,
    )
    .toArray()[0];
  return row === undefined
    ? undefined
    : {
        ...row,
        github: JSON.parse(row.github) as Plan.JsonObject,
        inputs: JSON.parse(row.inputs) as Plan.Json,
        trusted: row.trusted !== 0,
        held: row.held !== 0,
      };
}

/** Its concurrency group let it go, or it was cancelled: its steps go on. */
function releaseRun(sql: SqlStorage, runId: number): void {
  sql.exec("UPDATE ci_plans SET held = 0 WHERE run_id = ?", runId);
}

/** Another try at a step that couldn't be made; how many there were. */
function countTry(sql: SqlStorage, runId: number): number {
  return (
    sql
      .exec<{ tries: number }>(
        "UPDATE ci_plans SET tries = tries + 1 WHERE run_id = ? RETURNING tries",
        runId,
      )
      .toArray()[0]?.tries ?? 0
  );
}

function clearTries(sql: SqlStorage, runId: number): void {
  sql.exec(
    "UPDATE ci_plans SET tries = 0 WHERE run_id = ? AND tries > 0",
    runId,
  );
}

/** The run is over: its plan goes, and all of its jobs' but what a partial re-run needs. */
function dropRun(sql: SqlStorage, runId: number): void {
  sql.exec("DELETE FROM ci_plans WHERE run_id = ?", runId);
  sql.exec(
    "UPDATE ci_job_plans SET needs = '{}', secrets = '[]' WHERE run_id = ? AND needs != '{}'",
    runId,
  );
}

// ---- its jobs ----

type JobRow = {
  readonly jobId: number;
  readonly runId: number;
  readonly fileId: string;
  readonly matrix: string;
  readonly strategy: string;
  readonly late: number;
  readonly phase: Plans.Phase;
  readonly needs: string;
  readonly secrets: string;
  readonly continues: number;
  readonly outputs: string;
  readonly placedAt: number | null;
  readonly sentAt: number | null;
  readonly nextAt: number | null;
  readonly seenAt: number | null;
  readonly cancelAt: number | null;
  readonly tries: number;
  readonly error: string | null;
  readonly instance: Plan.Instance | null;
};

const JOB_COLUMNS =
  "job_id AS jobId, run_id AS runId, file_id AS fileId, matrix, strategy, late, phase, needs, secrets, " +
  "continues, outputs, placed_at AS placedAt, sent_at AS sentAt, next_at AS nextAt, seen_at AS seenAt, " +
  "cancel_at AS cancelAt, tries, error, instance";

const fromJobRow = (r: JobRow): Plans.Job => ({
  ...r,
  matrix: JSON.parse(r.matrix) as Plan.JsonObject,
  strategy: JSON.parse(r.strategy) as Plan.JsonObject,
  late: r.late !== 0,
  needs: JSON.parse(r.needs) as Plan.JsonObject,
  secrets: JSON.parse(r.secrets) as Plans.Job["secrets"],
  continues: r.continues !== 0,
  outputs: JSON.parse(r.outputs) as Plans.Outputs,
  instance: r.instance ?? undefined,
});

/** A job's plan; a late job's own row is put again as the first of the jobs that take its place. */
function putJob(sql: SqlStorage, j: Plans.JobDef): void {
  sql.exec(
    "INSERT OR REPLACE INTO ci_job_plans (job_id, run_id, file_id, matrix, strategy, late, phase, continues, outputs) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    j.jobId,
    j.runId,
    j.fileId,
    JSON.stringify(j.matrix),
    JSON.stringify(j.strategy),
    j.late ? 1 : 0,
    j.phase,
    j.continues ? 1 : 0,
    JSON.stringify(j.outputs),
  );
}

function selectJob(sql: SqlStorage, jobId: number): Plans.Job | undefined {
  const row = sql
    .exec<JobRow>(
      "SELECT " + JOB_COLUMNS + " FROM ci_job_plans WHERE job_id = ?",
      jobId,
    )
    .toArray()[0];
  return row === undefined ? undefined : fromJobRow(row);
}

/** A run's jobs' plans, every attempt's, in the order they were made. */
function selectJobs(sql: SqlStorage, runId: number): Plans.Job[] {
  return sql
    .exec<JobRow>(
      "SELECT " +
        JOB_COLUMNS +
        " FROM ci_job_plans WHERE run_id = ? ORDER BY job_id",
      runId,
    )
    .toArray()
    .map(fromJobRow);
}

/** The planner said it's ready: what it's given, and where it waits next. */
function setReady(
  sql: SqlStorage,
  jobId: number,
  ready: Plan.Ready,
  phase: "group" | "place",
): void {
  sql.exec(
    "UPDATE ci_job_plans SET phase = ?, needs = ?, secrets = ?, continues = ?, instance = ? WHERE job_id = ? AND phase = 'waiting'",
    phase,
    JSON.stringify(ready.needs),
    JSON.stringify(ready.allSecrets ? "all" : ready.secrets),
    ready.continues ? 1 : 0,
    ready.instance ?? null,
    jobId,
  );
}

/** Its concurrency group let it go: it waits for a place. */
function leaveGroup(sql: SqlStorage, jobId: number): void {
  sql.exec(
    "UPDATE ci_job_plans SET phase = 'place' WHERE job_id = ? AND phase = 'group'",
    jobId,
  );
}

/** It has a place: its container is asked for from now. */
function setPlaced(sql: SqlStorage, jobId: number, now: number): void {
  sql.exec(
    "UPDATE ci_job_plans SET phase = 'starting', placed_at = ?, next_at = ? WHERE job_id = ? AND phase = 'place'",
    now,
    now,
    jobId,
  );
}

/** Its container is asked for (again), before the call; asked once more at `next` if it never reports. */
function setSent(
  sql: SqlStorage,
  jobId: number,
  now: number,
  next: number,
): void {
  sql.exec(
    "UPDATE ci_job_plans SET sent_at = COALESCE(sent_at, ?), next_at = ? " +
      "WHERE job_id = ? AND phase = 'starting'",
    now,
    next,
    jobId,
  );
}

/** What went wrong with its start or stop, another try counted, and when to try again. */
function setRetry(
  sql: SqlStorage,
  jobId: number,
  next: number,
  error: string,
): void {
  sql.exec(
    "UPDATE ci_job_plans SET next_at = ?, error = ?, tries = tries + 1 " +
      "WHERE job_id = ? AND phase IN ('starting', 'stopping')",
    next,
    error.slice(0, MAX_ERROR),
    jobId,
  );
}

/**
 * The job made a call of its own: it runs. A write at most every SEEN_EVERY_MS. False for one that
 * was never started, or is over: no call is its.
 */
function heard(sql: SqlStorage, jobId: number, now: number): boolean {
  const phase = selectJob(sql, jobId)?.phase;
  if (phase !== "starting" && phase !== "running") return false;
  sql.exec(
    "UPDATE ci_job_plans SET phase = 'running', seen_at = ?, next_at = NULL, error = NULL " +
      "WHERE job_id = ? AND (phase = 'starting' OR (phase = 'running' AND seen_at < ?))",
    now,
    jobId,
    now - SEEN_EVERY_MS,
  );
  return true;
}

function setOutputs(
  sql: SqlStorage,
  jobId: number,
  outputs: Plans.Outputs,
): void {
  sql.exec(
    "UPDATE ci_job_plans SET outputs = ? WHERE job_id = ?",
    JSON.stringify(outputs),
    jobId,
  );
}

/** How many characters the run's other jobs' outputs take, this attempt's and those carried over. */
function outputsBesides(
  sql: SqlStorage,
  runId: number,
  jobId: number,
  attempt: number,
): number {
  return sql
    .exec<{ n: number }>(
      "SELECT COALESCE(SUM(LENGTH(p.outputs)), 0) AS n FROM ci_job_plans p JOIN ci_checks c ON c.check_id = p.job_id " +
        "WHERE p.run_id = ? AND p.job_id != ? AND c.attempt = ?",
      runId,
      jobId,
      attempt,
    )
    .one().n;
}

/** Ask a job that was started to stop: when it was first asked. */
function setCancel(sql: SqlStorage, jobId: number, now: number): void {
  sql.exec(
    "UPDATE ci_job_plans SET cancel_at = COALESCE(cancel_at, ?) WHERE job_id = ?",
    now,
    jobId,
  );
}

/**
 * The job is over: whatever its container is doing, it's to be stopped, and it keeps its place until
 * it is. One whose container was never asked for has nothing to stop. Its run takes its next step.
 */
function setOver(sql: SqlStorage, jobId: number, now: number): void {
  const before = selectJob(sql, jobId);
  if (
    before === undefined ||
    before.phase === "over" ||
    before.phase === "stopping"
  )
    return;
  const stops = before.sentAt !== null;
  sql.exec(
    "UPDATE ci_job_plans SET phase = ?, next_at = ?, tries = 0, error = NULL WHERE job_id = ?",
    stops ? "stopping" : "over",
    stops ? now : null,
    jobId,
  );
  armStep(sql, before.runId, now);
  // Its container to stop, or the place it had or waited for to give back.
  if (stops || before.phase === "starting" || before.phase === "place")
    armPump(sql, now);
}

/** Its container is stopped. */
function setStopped(sql: SqlStorage, jobId: number): void {
  sql.exec(
    "UPDATE ci_job_plans SET phase = 'over', next_at = NULL, error = NULL WHERE job_id = ? AND phase = 'stopping'",
    jobId,
  );
}

// ---- the jobs in flight ----

/** The jobs holding one of the payer's places, at most `limit`. */
function selectHolding(sql: SqlStorage, limit: number): number[] {
  return sql
    .exec<{ jobId: number }>(
      "SELECT job_id AS jobId FROM ci_job_plans WHERE phase IN ('starting', 'running', 'stopping') " +
        "ORDER BY job_id LIMIT ?",
      limit,
    )
    .toArray()
    .map((r) => r.jobId);
}

/** The jobs waiting for a place, the oldest first, at most `limit`. */
function selectWanting(sql: SqlStorage, limit: number): number[] {
  return sql
    .exec<{ jobId: number }>(
      "SELECT job_id AS jobId FROM ci_job_plans WHERE phase = 'place' ORDER BY job_id LIMIT ?",
      limit,
    )
    .toArray()
    .map((r) => r.jobId);
}

/** Jobs in `phase` to do something about by `now`, the longest due first, at most `limit`. */
function selectDue(
  sql: SqlStorage,
  phase: "starting" | "stopping",
  now: number,
  limit: number,
): Plans.Job[] {
  return sql
    .exec<JobRow>(
      "SELECT " +
        JOB_COLUMNS +
        " FROM ci_job_plans WHERE phase = ? AND next_at <= ? ORDER BY next_at, job_id LIMIT ?",
      phase,
      now,
      limit,
    )
    .toArray()
    .map(fromJobRow);
}

/** Jobs told to stop whose runner hasn't been called about it, at most `limit`. */
function selectUntold(sql: SqlStorage, limit: number): Plans.Job[] {
  return sql
    .exec<JobRow>(
      "SELECT " +
        JOB_COLUMNS +
        " FROM ci_job_plans WHERE phase = 'running' AND cancel_at IS NOT NULL AND next_at IS NULL " +
        "ORDER BY job_id LIMIT ?",
      limit,
    )
    .toArray()
    .map(fromJobRow);
}

/** Its runner was called about its cancel, whatever came of it: once is enough. */
function setCancelSent(sql: SqlStorage, jobId: number, now: number): void {
  sql.exec(
    "UPDATE ci_job_plans SET next_at = ? WHERE job_id = ? AND phase = 'running'",
    now,
    jobId,
  );
}

/** What's the matter with a job in flight: it has gone quiet, was never taken, or won't stop. */
type Trouble = "silent" | "never" | "stubborn";

interface Limits {
  /** A running job not heard from since. */
  readonly silent: number;
  /** A starting one placed before, whose container never came. */
  readonly never: number;
  /** One told to stop before, still going. */
  readonly stubborn: number;
}

/** The jobs in flight past a limit, at most `limit`. */
function selectTrouble(
  sql: SqlStorage,
  at: Limits,
  limit: number,
): { readonly jobId: number; readonly what: Trouble }[] {
  return sql
    .exec<{ jobId: number; what: Trouble }>(
      "SELECT job_id AS jobId, CASE WHEN cancel_at < ?3 THEN 'stubborn' WHEN phase = 'running' THEN 'silent' ELSE 'never' END AS what " +
        "FROM ci_job_plans WHERE phase IN ('starting', 'running') AND (cancel_at < ?3 OR " +
        "(phase = 'running' AND seen_at < ?1) OR (phase = 'starting' AND placed_at < ?2)) ORDER BY job_id LIMIT ?4",
      at.silent,
      at.never,
      at.stubborn,
      limit,
    )
    .toArray();
}

/** When the pump next has something to do: the soonest start or stop due, and the first cancel asked. */
function selectNext(sql: SqlStorage): {
  readonly active: boolean;
  readonly due: number | null;
  readonly cancelAt: number | null;
  readonly untold: boolean;
} {
  const r = sql
    .exec<{
      active: number;
      due: number | null;
      cancelAt: number | null;
      untold: number;
    }>(
      "SELECT COUNT(*) AS active, MIN(CASE WHEN phase IN ('starting', 'stopping') THEN next_at END) AS due, " +
        "MIN(CASE WHEN phase IN ('starting', 'running') THEN cancel_at END) AS cancelAt, " +
        "COALESCE(SUM(phase = 'running' AND cancel_at IS NOT NULL AND next_at IS NULL), 0) AS untold " +
        "FROM ci_job_plans WHERE phase IN ('place', 'starting', 'running', 'stopping')",
    )
    .one();
  return {
    active: r.active > 0,
    due: r.due,
    cancelAt: r.cancelAt,
    untold: r.untold > 0,
  };
}

export type { StepMessage, PumpMessage, Trouble, Limits };
export {
  SEEN_EVERY_MS,
  armPump,
  armStep,
  clearTries,
  countTry,
  disarmPump,
  dropRun,
  heard,
  leaveGroup,
  outputsBesides,
  putJob,
  putRun,
  releaseRun,
  selectDue,
  selectHolding,
  selectJob,
  selectJobs,
  selectNext,
  selectPumpDue,
  selectRun,
  selectTold,
  selectTrouble,
  selectUntold,
  selectWanting,
  setCancel,
  setCancelSent,
  setOutputs,
  setOver,
  setPlaced,
  setReady,
  setRetry,
  setSent,
  setStopped,
  setTold,
};
