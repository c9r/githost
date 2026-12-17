// A run attempt's logs ZIP mark (migrations/ci/0009-logs-zip.sql): none, building or built, one row
// per (run, attempt). Only CiLogsOps writes it, each change one statement inside the Domain's own
// serialization, so two downloads can't both take a mark. And the jobs a ZIP is built from: an
// attempt's jobs with their logs' state, one index range of at most a run's 256.
//
// ci/prune's rows (migrations/ci/0011-log-retention.sql): the expired logs and ZIPs a step deletes,
// each kind one index range in expiry order; their marking once the engine deleted them; and the
// one queued ci/prune's mark.
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Ci from "./ci.ts";

/** An attempt's mark as its row holds it; undefined: none. */
type LogsZipMark =
  | {
      readonly state: "building";
      readonly token: string;
      readonly startedAt: number;
    }
  | {
      readonly state: "built";
      readonly token: string;
      readonly startedAt: number;
      readonly bytes: number;
      readonly builtAt: number;
    };

type MarkRow = {
  readonly state: "building" | "built";
  readonly token: string;
  readonly startedAt: number;
  readonly bytes: number | null;
  readonly builtAt: number | null;
};

function selectMark(
  sql: SqlStorage,
  runId: number,
  attempt: number,
): LogsZipMark | undefined {
  const row = sql
    .exec<MarkRow>(
      "SELECT state, token, started_at AS startedAt, bytes, built_at AS builtAt FROM ci_logs_zips WHERE run_id = ? AND attempt = ?",
      runId,
      attempt,
    )
    .toArray()[0];
  if (row === undefined) return undefined;
  if (row.state === "built" && row.bytes !== null && row.builtAt !== null)
    return {
      state: "built",
      token: row.token,
      startedAt: row.startedAt,
      bytes: row.bytes,
      builtAt: row.builtAt,
    };
  return { state: "building", token: row.token, startedAt: row.startedAt };
}

/** The attempt's mark taken by `token` at `now`: building, whatever it was (the caller checked). */
function takeMark(
  sql: SqlStorage,
  runId: number,
  attempt: number,
  token: string,
  now: number,
): void {
  sql.exec(
    "INSERT INTO ci_logs_zips (run_id, attempt, state, token, started_at) VALUES (?, ?, 'building', ?, ?) " +
      "ON CONFLICT (run_id, attempt) DO UPDATE SET state = 'building', token = excluded.token, " +
      "started_at = excluded.started_at, bytes = NULL, built_at = NULL",
    runId,
    attempt,
    token,
    now,
  );
}

/** Built, `bytes` long, if `token` still holds the mark. → whether it did. */
function settleBuilt(
  sql: SqlStorage,
  runId: number,
  attempt: number,
  token: string,
  bytes: number,
  now: number,
): boolean {
  return (
    sql.exec(
      "UPDATE ci_logs_zips SET state = 'built', bytes = ?, built_at = ? " +
        "WHERE run_id = ? AND attempt = ? AND token = ? AND state = 'building'",
      bytes,
      now,
      runId,
      attempt,
      token,
    ).rowsWritten > 0
  );
}

/** The mark let go (its build failed), if `token` still holds it: none again. */
function releaseMark(
  sql: SqlStorage,
  runId: number,
  attempt: number,
  token: string,
): void {
  sql.exec(
    "DELETE FROM ci_logs_zips WHERE run_id = ? AND attempt = ? AND token = ? AND state = 'building'",
    runId,
    attempt,
    token,
  );
}

/** One job of an attempt, as its ZIP reads it: its state, its name, and its log's row. */
type ZipJobRow = {
  readonly jobId: number;
  /** The job whose stored log this is: itself, or the one a re-run carried it over from. */
  readonly logJobId: number;
  readonly name: string;
  readonly status: Ci.Status;
  readonly completedAt: number | null;
  readonly logBytes: number | null;
  readonly logAt: number | null;
  readonly logGoneAt: number | null;
};

/** Every job of run `runId` at `attempt`, in the order they were made: at most a run's 256. */
function selectZipJobs(
  sql: SqlStorage,
  runId: number,
  attempt: number,
): ZipJobRow[] {
  return sql
    .exec<ZipJobRow>(
      "SELECT check_id AS jobId, coalesce(log_of, check_id) AS logJobId, name, status, completed_at AS completedAt, log_bytes AS logBytes, " +
        "log_at AS logAt, log_gone_at AS logGoneAt FROM ci_checks WHERE run_id = ? AND attempt = ? AND kind = 'job' ORDER BY check_id",
      runId,
      attempt,
    )
    .toArray();
}

/** A job's log a prune step deletes: the job, and the job whose key holds it (see ZipJobRow). */
type ExpiredLogRow = { readonly jobId: number; readonly logJobId: number };

/** A logs ZIP a prune step deletes: its attempt, and the token its row had when selected. */
type ExpiredZipRow = {
  readonly runId: number;
  readonly attempt: number;
  readonly token: string;
};

/**
 * Job logs stored at or before `before` and not yet deleted, oldest first, at most `limit`: one
 * range of ci_checks_log_kept.
 */
function selectExpiredLogs(
  sql: SqlStorage,
  before: number,
  limit: number,
): ExpiredLogRow[] {
  return sql
    .exec<ExpiredLogRow>(
      "SELECT check_id AS jobId, coalesce(log_of, check_id) AS logJobId FROM ci_checks WHERE log_at IS NOT NULL AND log_gone_at IS NULL " +
        "AND log_at <= ? ORDER BY log_at LIMIT ?",
      before,
      limit,
    )
    .toArray();
}

/**
 * Logs ZIPs built (or, for a build that died, started) at or before `before`, oldest first, at
 * most `limit`: one range of ci_logs_zips_at.
 */
function selectExpiredZips(
  sql: SqlStorage,
  before: number,
  limit: number,
): ExpiredZipRow[] {
  return sql
    .exec<ExpiredZipRow>(
      "SELECT run_id AS runId, attempt, token FROM ci_logs_zips " +
        "WHERE coalesce(built_at, started_at) <= ? ORDER BY coalesce(built_at, started_at) LIMIT ?",
      before,
      limit,
    )
    .toArray();
}

/** The oldest time a kept log or ZIP expires from (stored, built or started), or null: none kept. */
function selectOldestKept(sql: SqlStorage): number | null {
  const log = sql
    .exec<{ at: number | null }>(
      "SELECT min(log_at) AS at FROM ci_checks WHERE log_at IS NOT NULL AND log_gone_at IS NULL",
    )
    .one().at;
  const zip = sql
    .exec<{ at: number | null }>(
      "SELECT min(coalesce(built_at, started_at)) AS at FROM ci_logs_zips",
    )
    .one().at;
  return log === null ? zip : zip === null ? log : Math.min(log, zip);
}

/**
 * Jobs `jobIds`' logs deleted from the bucket at `now`: still `expired` to a read, never selected
 * again. Only a log still stored at or before `before`, as selected (one stored again since is new).
 */
function markLogsGone(
  sql: SqlStorage,
  jobIds: readonly number[],
  before: number,
  now: number,
): void {
  sql.exec(
    "UPDATE ci_checks SET log_gone_at = ? WHERE check_id IN (SELECT value FROM json_each(?)) AND log_at <= ?",
    now,
    JSON.stringify(jobIds),
    before,
  );
}

/**
 * The ZIPs' rows dropped once their objects are deleted, each only while it holds the token it was
 * selected with (a download that retook a dead build's mark meanwhile keeps its own). A row per
 * ZIP, at most a prune step's batch.
 */
function deleteZips(sql: SqlStorage, zips: readonly ExpiredZipRow[]): void {
  for (const z of zips)
    sql.exec(
      "DELETE FROM ci_logs_zips WHERE run_id = ? AND attempt = ? AND token = ?",
      z.runId,
      z.attempt,
      z.token,
    );
}

/**
 * Arm the one ci/prune for `due` unless one is armed for no later. True when the caller must
 * enqueue it: the mark and the message are written in the same transaction.
 */
function armPrune(sql: SqlStorage, due: number): boolean {
  const armed = sql
    .exec<{ due: number }>("SELECT due FROM ci_prune_armed WHERE id = 1")
    .toArray()[0];
  if (armed !== undefined && armed.due <= due) return false;
  sql.exec(
    "INSERT INTO ci_prune_armed (id, due) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET due = excluded.due",
    due,
  );
  return true;
}

/** The queued ci/prune has started: the next one is armed afresh. */
function disarmPrune(sql: SqlStorage): void {
  sql.exec("DELETE FROM ci_prune_armed WHERE id = 1");
}

/** Live part `seq` of job `jobId` uploaded: its log_parts at least one past it. */
function notePart(sql: SqlStorage, jobId: number, seq: number): void {
  sql.exec(
    "UPDATE ci_checks SET log_parts = max(log_parts, ?) WHERE check_id = ? AND kind = 'job'",
    seq + 1,
    jobId,
  );
}

export type { ExpiredLogRow, ExpiredZipRow, LogsZipMark, ZipJobRow };
export {
  notePart,
  armPrune,
  deleteZips,
  disarmPrune,
  markLogsGone,
  releaseMark,
  selectExpiredLogs,
  selectExpiredZips,
  selectMark,
  selectOldestKept,
  selectZipJobs,
  settleBuilt,
  takeMark,
};
