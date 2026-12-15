// The ci aspect's concurrency places (migrations/ci 0014). Only ci-concurrency-ops.ts writes them,
// inside its callers' transactions.
import type { SqlStorage } from "@cloudflare/workers-types";

/** A run's place or a job's. */
type ConcurrencyKind = "run" | "job";

/** Where a place stands: holding its group, or waiting for it. */
type ConcurrencyState = "running" | "pending";

interface ConcurrencyRef {
  readonly kind: ConcurrencyKind;
  readonly id: number;
}

interface ConcurrencyDef extends ConcurrencyRef {
  readonly runId: number;
  /** The group, folded to lower case: what places compare by. */
  readonly grp: string;
  /** The group as the workflow wrote it, trimmed. */
  readonly label: string;
  readonly state: ConcurrencyState;
}

interface ConcurrencyVal extends ConcurrencyDef {
  /** A newer arrival with cancel-in-progress replaced this running place. */
  readonly cancel: boolean;
}

/** A row as SQL reads it (a type, so it meets SqlStorage's record constraint): cancel is 0 or 1. */
type ConcurrencyRow = {
  readonly kind: ConcurrencyKind;
  readonly id: number;
  readonly runId: number;
  readonly grp: string;
  readonly label: string;
  readonly state: ConcurrencyState;
  readonly cancel: number;
};

const COLUMNS = "kind, id, run_id AS runId, grp, label, state, cancel";

function fromRow(row: ConcurrencyRow): ConcurrencyVal {
  return { ...row, cancel: row.cancel !== 0 };
}

function selectPlace(
  sql: SqlStorage,
  ref: ConcurrencyRef,
): ConcurrencyVal | undefined {
  const row = sql
    .exec<ConcurrencyRow>(
      "SELECT " + COLUMNS + " FROM ci_concurrency WHERE kind = ? AND id = ?",
      ref.kind,
      ref.id,
    )
    .toArray()[0];
  return row === undefined ? undefined : fromRow(row);
}

/** A group's places: at most a running and a pending live one, and the finished ones not yet dropped. */
function selectGroup(sql: SqlStorage, grp: string): ConcurrencyVal[] {
  return sql
    .exec<ConcurrencyRow>(
      "SELECT " + COLUMNS + " FROM ci_concurrency WHERE grp = ?",
      grp,
    )
    .toArray()
    .map(fromRow);
}

function insertPlace(
  sql: SqlStorage,
  place: ConcurrencyDef,
  now: number,
): void {
  sql.exec(
    "INSERT INTO ci_concurrency (kind, id, run_id, grp, label, state, cancel, at) VALUES (?, ?, ?, ?, ?, ?, 0, ?)",
    place.kind,
    place.id,
    place.runId,
    place.grp,
    place.label,
    place.state,
    now,
  );
}

function deletePlace(sql: SqlStorage, ref: ConcurrencyRef): void {
  sql.exec(
    "DELETE FROM ci_concurrency WHERE kind = ? AND id = ?",
    ref.kind,
    ref.id,
  );
}

function markRunning(sql: SqlStorage, ref: ConcurrencyRef, now: number): void {
  sql.exec(
    "UPDATE ci_concurrency SET state = 'running', at = ? WHERE kind = ? AND id = ?",
    now,
    ref.kind,
    ref.id,
  );
}

function markCancel(sql: SqlStorage, ref: ConcurrencyRef): void {
  sql.exec(
    "UPDATE ci_concurrency SET cancel = 1 WHERE kind = ? AND id = ?",
    ref.kind,
    ref.id,
  );
}

/** Whether running job `jobId` was replaced by a newer one with cancel-in-progress. */
function jobCancelled(sql: SqlStorage, jobId: number): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM ci_concurrency WHERE kind = 'job' AND id = ? AND cancel = 1",
        jobId,
      )
      .toArray().length > 0
  );
}

export type {
  ConcurrencyKind as Kind,
  ConcurrencyState as State,
  ConcurrencyRef as Ref,
  ConcurrencyDef as Def,
  ConcurrencyVal as Val,
};
export {
  selectPlace as select,
  selectGroup,
  insertPlace as insert,
  deletePlace as delete,
  markRunning,
  markCancel,
  jobCancelled,
};
