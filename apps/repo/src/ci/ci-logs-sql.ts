// A run attempt's logs ZIP mark (migrations/ci/0009-logs-zip.sql): none, building or built, one row
// per (run, attempt). Only CiLogsOps writes it, each change one statement inside the Domain's own
// serialization, so two downloads can't both take a mark. And the jobs a ZIP is built from: an
// attempt's jobs with their logs' state, one index range of at most a run's 256.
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
  readonly name: string;
  readonly status: Ci.Status;
  readonly completedAt: number | null;
  readonly logBytes: number | null;
  readonly logAt: number | null;
};

/** Every job of run `runId` at `attempt`, in the order they were made: at most a run's 256. */
function selectZipJobs(
  sql: SqlStorage,
  runId: number,
  attempt: number,
): ZipJobRow[] {
  return sql
    .exec<ZipJobRow>(
      "SELECT check_id AS jobId, name, status, completed_at AS completedAt, log_bytes AS logBytes, " +
        "log_at AS logAt FROM ci_checks WHERE run_id = ? AND attempt = ? AND kind = 'job' ORDER BY check_id",
      runId,
      attempt,
    )
    .toArray();
}

export type { LogsZipMark, ZipJobRow };
export { releaseMark, selectMark, selectZipJobs, settleBuilt, takeMark };
