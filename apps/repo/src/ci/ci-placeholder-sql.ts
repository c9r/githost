// The ci aspect's placeholders (migrations/ci/0018-placeholders.sql): a dispatch's runs, queued the
// moment it's admitted, before any runner takes it. A placeholder is an ordinary run with no jobs;
// the runner's registration of its workflow adopts it (CiDispatchOps.registerInTransaction), and
// the runner's settled list drops those it won't start.
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Ci from "./ci.ts";
import type * as Dispatch from "./ci-dispatch.ts";

/** Whether the dispatch's placeholders were made already (once, on its first admitted try). */
function isPlaced(sql: SqlStorage, ref: Dispatch.Ref): boolean {
  return (
    sql
      .exec<{ placed: number }>(
        "SELECT placed FROM ci_dispatches WHERE dispatch_id = ?",
        ref.dispatchId,
      )
      .toArray()[0]?.placed === 1
  );
}

function markPlaced(sql: SqlStorage, ref: Dispatch.Ref): void {
  sql.exec(
    "UPDATE ci_dispatches SET placed = 1 WHERE dispatch_id = ?",
    ref.dispatchId,
  );
}

/** Run `runId` stands for the dispatch's `workflowPath` until the runner registers it. */
function insert(
  sql: SqlStorage,
  ref: Dispatch.Ref,
  workflowPath: string,
  runId: number,
): void {
  sql.exec(
    "INSERT INTO ci_placeholders (dispatch_id, workflow_path, run_id) VALUES (?, ?, ?)",
    ref.dispatchId,
    workflowPath,
    runId,
  );
}

/** The placeholder for the dispatch's `workflowPath`, taken (its row gone): its run, or undefined. */
function take(
  sql: SqlStorage,
  ref: Dispatch.Ref,
  workflowPath: string,
): number | undefined {
  return sql
    .exec<{ runId: number }>(
      "DELETE FROM ci_placeholders WHERE dispatch_id = ? AND workflow_path = ? RETURNING run_id AS runId",
      ref.dispatchId,
      workflowPath,
    )
    .toArray()[0]?.runId;
}

/** The dispatch's placeholders no runner has registered, taken: their runs. */
function takeAll(sql: SqlStorage, ref: Dispatch.Ref): number[] {
  return sql
    .exec<{ runId: number }>(
      "DELETE FROM ci_placeholders WHERE dispatch_id = ? RETURNING run_id AS runId",
      ref.dispatchId,
    )
    .toArray()
    .map((r) => r.runId);
}

/** The dispatch's placeholders for workflows not in `keep`, taken: their runs. */
function takeOthers(
  sql: SqlStorage,
  ref: Dispatch.Ref,
  keep: readonly string[],
): number[] {
  return sql
    .exec<{ runId: number }>(
      "DELETE FROM ci_placeholders WHERE dispatch_id = ? AND workflow_path NOT IN (SELECT value FROM json_each(?)) " +
        "RETURNING run_id AS runId",
      ref.dispatchId,
      JSON.stringify(keep),
    )
    .toArray()
    .map((r) => r.runId);
}

/** A placeholder run gone: it and its suite (it has no jobs). Its counts go by trigger. */
function dropRun(sql: SqlStorage, runId: number): void {
  sql.exec("DELETE FROM ci_suites WHERE run_id = ?", runId);
  sql.exec("DELETE FROM ci_runs WHERE run_id = ?", runId);
}

/** A placeholder run cancelled with its dispatch, before it had any job: completed as of `now`. */
function cancelRun(sql: SqlStorage, runId: number, now: number): void {
  sql.exec(
    "UPDATE ci_runs SET status = 'completed', conclusion = 'cancelled', updated_at = ? WHERE run_id = ?",
    now,
    runId,
  );
}

/** A workflow's name as last registered, or null when none was. */
function knownName(sql: SqlStorage, workflowPath: string): string | null {
  return (
    sql
      .exec<{ name: string }>(
        "SELECT name FROM ci_workflows WHERE path = ?",
        workflowPath,
      )
      .toArray()[0]?.name ?? null
  );
}

/** An adopted placeholder takes the title the runner gave, when it had none. */
function titleIfNone(sql: SqlStorage, runId: number, title: string): void {
  sql.exec(
    "UPDATE ci_runs SET title = ? WHERE run_id = ? AND title IS NULL",
    title,
    runId,
  );
}

type WaitingRow = {
  readonly runId: number;
  readonly state: "pending";
  readonly tries: number;
  readonly nextAt: number | null;
  readonly error: string | null;
};

/** Of `runIds`, the placeholders whose dispatch no runner has taken yet, with its tries. */
function waiting(
  sql: SqlStorage,
  runIds: readonly number[],
): Map<number, Ci.DispatchState> {
  const out = new Map<number, Ci.DispatchState>();
  if (runIds.length === 0) return out;
  for (const r of sql.exec<WaitingRow>(
    "SELECT p.run_id AS runId, d.state, d.tries, d.next_at AS nextAt, d.error FROM ci_placeholders p " +
      "JOIN ci_dispatches d ON d.dispatch_id = p.dispatch_id " +
      "WHERE p.run_id IN (SELECT value FROM json_each(?)) AND d.state = 'pending'",
    JSON.stringify(runIds),
  ))
    out.set(r.runId, {
      state: r.state,
      tries: r.tries,
      nextAt: r.nextAt,
      error: r.error,
    });
  return out;
}

export {
  dropRun,
  knownName,
  titleIfNone,
  cancelRun,
  insert,
  isPlaced,
  markPlaced,
  take,
  takeAll,
  takeOthers,
  waiting,
};
