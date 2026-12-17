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

/** A row as SQL reads it (a type, so it meets SqlStorage's record constraint). */
type ConcurrencyRow = {
  readonly kind: ConcurrencyKind;
  readonly id: number;
  readonly runId: number;
  readonly grp: string;
  readonly label: string;
  readonly state: ConcurrencyState;
};

const COLUMNS = "kind, id, run_id AS runId, grp, label, state";

function selectPlace(
  sql: SqlStorage,
  ref: ConcurrencyRef,
): ConcurrencyDef | undefined {
  const row = sql
    .exec<ConcurrencyRow>(
      "SELECT " + COLUMNS + " FROM ci_concurrency WHERE kind = ? AND id = ?",
      ref.kind,
      ref.id,
    )
    .toArray()[0];
  return row;
}

/** A group's places: at most a running and a pending live one, and the finished ones not yet dropped. */
function selectGroup(sql: SqlStorage, grp: string): ConcurrencyDef[] {
  return sql
    .exec<ConcurrencyRow>(
      "SELECT " + COLUMNS + " FROM ci_concurrency WHERE grp = ?",
      grp,
    )
    .toArray();
}

function insertPlace(
  sql: SqlStorage,
  place: ConcurrencyDef,
  now: number,
): void {
  sql.exec(
    "INSERT INTO ci_concurrency (kind, id, run_id, grp, label, state, at) VALUES (?, ?, ?, ?, ?, ?, ?)",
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

/** The groups run `runId` or a job of it has a place in, by the run's own index. */
function selectGroupsOf(sql: SqlStorage, runId: number): string[] {
  return sql
    .exec<{ grp: string }>(
      "SELECT DISTINCT grp FROM ci_concurrency WHERE run_id = ?",
      runId,
    )
    .toArray()
    .map((r) => r.grp);
}

export type {
  ConcurrencyKind as Kind,
  ConcurrencyState as State,
  ConcurrencyRef as Ref,
  ConcurrencyDef as Def,
  ConcurrencyDef as Val,
};
export {
  selectPlace as select,
  selectGroup,
  insertPlace as insert,
  deletePlace as delete,
  markRunning,
  selectGroupsOf,
};
