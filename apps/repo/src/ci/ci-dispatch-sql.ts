// The ci aspect's dispatches (migrations/ci/0003-dispatches.sql). Only this module writes them. Every
// read is a primary-key lookup or one range of ci_dispatches_due, bounded by its LIMIT.
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Dispatch from "./ci-dispatch.ts";

/** A recorded error's most characters. */
const MAX_ERROR = 500;

const COLUMNS =
  "dispatch_id AS dispatchId, event_id AS eventId, body, actor_id AS actorId, " +
  "actor_owner_id AS actorOwnerId, state, tries, " +
  "next_at AS nextAt, sent_at AS sentAt, error, created_at AS createdAt";

function fromDispatchRow(r: Dispatch.Row): Dispatch.Val {
  return { ...r, body: JSON.parse(r.body) as Dispatch.Body };
}

/** Where the merge queue keeps its groups' refs: a dispatch there runs for a group. */
const QUEUE_REFS = "refs/heads/gh-readonly-queue/";

function isGroupRef(ref: string): boolean {
  return ref.startsWith(QUEUE_REFS);
}

/** The dispatches made for the group at `ref` that aren't over: one index range, the group's own. */
function selectGroup(sql: SqlStorage, ref: string): Dispatch.Val[] {
  return sql
    .exec<Dispatch.Row>(
      "SELECT " +
        COLUMNS +
        " FROM ci_dispatches WHERE group_ref = ? AND state IN ('pending', 'sent')",
      ref,
    )
    .toArray()
    .map(fromDispatchRow);
}

/**
 * Insert a pending dispatch, due at `due`. An event recorded twice makes one: the second insert of
 * an `eventId` writes nothing, and the answer is false.
 */
function insertDispatch(
  sql: SqlStorage,
  d: Dispatch.Def,
  due: number,
  now: number,
): boolean {
  return (
    sql.exec(
      "INSERT INTO ci_dispatches (dispatch_id, event_id, body, actor_id, actor_owner_id, rerun_of, group_ref, " +
        "state, tries, next_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?) ON CONFLICT (event_id) DO NOTHING",
      d.dispatchId,
      d.eventId,
      JSON.stringify(d.body),
      d.actorId,
      d.actorOwnerId,
      d.body.rerun?.runId ?? null,
      isGroupRef(d.body.ref) ? d.body.ref : null,
      due,
      now,
    ).rowsWritten > 0
  );
}

function selectDispatch(
  sql: SqlStorage,
  ref: Dispatch.Ref,
): Dispatch.Val | undefined {
  const row = sql
    .exec<Dispatch.Row>(
      "SELECT " + COLUMNS + " FROM ci_dispatches WHERE dispatch_id = ?",
      ref.dispatchId,
    )
    .toArray()[0];
  return row === undefined ? undefined : fromDispatchRow(row);
}

/** At most `limit` pending dispatches due by `now`, the longest waiting first. */
function selectDue(
  sql: SqlStorage,
  now: number,
  limit: number,
): Dispatch.Val[] {
  return sql
    .exec<Dispatch.Row>(
      "SELECT " +
        COLUMNS +
        " FROM ci_dispatches WHERE state = 'pending' AND next_at <= ? ORDER BY next_at LIMIT ?",
      now,
      limit,
    )
    .toArray()
    .map(fromDispatchRow);
}

/** When the next pending dispatch is due, or null when none is pending. */
function selectNextDue(sql: SqlStorage): number | null {
  return sql
    .exec<{ next: number | null }>(
      "SELECT MIN(next_at) AS next FROM ci_dispatches WHERE state = 'pending'",
    )
    .one().next;
}

/** Planned, and its runs registered. Only a pending dispatch moves. */
function markSent(sql: SqlStorage, ref: Dispatch.Ref, now: number): void {
  sql.exec(
    "UPDATE ci_dispatches SET state = 'sent', sent_at = ?, next_at = NULL, error = NULL " +
      "WHERE dispatch_id = ? AND state = 'pending'",
    now,
    ref.dispatchId,
  );
}

/**
 * The runs the dispatch registered that are still its to finish: at the attempt it registered (a
 * later attempt is another dispatch's) and not completed. A dispatch's registrations are its
 * workflows, a bounded few.
 */
function selectOpenRuns(sql: SqlStorage, ref: Dispatch.Ref): number[] {
  return sql
    .exec<{ runId: number }>(
      "SELECT g.run_id AS runId FROM ci_registrations g JOIN ci_runs r ON r.run_id = g.run_id AND r.attempt = g.attempt " +
        "WHERE g.dispatch_id = ? AND r.status != 'completed' ORDER BY g.run_id",
      ref.dispatchId,
    )
    .toArray()
    .map((r) => r.runId);
}

/** Not taken: try again at `nextAt`, the try counted and why kept. */
function markRetry(
  sql: SqlStorage,
  ref: Dispatch.Ref,
  nextAt: number,
  error: string,
): void {
  sql.exec(
    "UPDATE ci_dispatches SET tries = tries + 1, next_at = ?, error = ? " +
      "WHERE dispatch_id = ? AND state = 'pending'",
    nextAt,
    error.slice(0, MAX_ERROR),
    ref.dispatchId,
  );
}

/** It ends without a runner: `refused` (the payer is over its CI limit) or `failed` (no runner took it in time). */
function markEnded(
  sql: SqlStorage,
  ref: Dispatch.Ref,
  state: "refused" | "failed" | "cancelled",
  error: string,
): void {
  sql.exec(
    "UPDATE ci_dispatches SET state = ?, next_at = NULL, error = ? " +
      "WHERE dispatch_id = ? AND state = 'pending'",
    state,
    error.slice(0, MAX_ERROR),
    ref.dispatchId,
  );
}

/**
 * Did dispatch `ref` register attempt `attempt` of run `runId`? A re-run's dispatch registers the
 * run for its next attempt, so an earlier attempt's dispatch reaches none of the next one's jobs.
 * Its registrations are a PK range, one per workflow.
 */
function registeredRun(
  sql: SqlStorage,
  ref: Dispatch.Ref,
  runId: number,
  attempt: number,
): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM ci_registrations WHERE dispatch_id = ? AND run_id = ? AND attempt = ? LIMIT 1",
        ref.dispatchId,
        runId,
        attempt,
      )
      .toArray().length > 0
  );
}

/** Whether the dispatch registered run `runId`, at any attempt (a runner reads its run's artifacts). */
function registeredRunAnyAttempt(
  sql: SqlStorage,
  ref: Dispatch.Ref,
  runId: number,
): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM ci_registrations WHERE dispatch_id = ? AND run_id = ? LIMIT 1",
        ref.dispatchId,
        runId,
      )
      .toArray().length > 0
  );
}

/**
 * When the dispatch's work ended: the latest update of its registered runs once every one of them
 * has completed, else null (none registered yet, or one still going). One index range: a
 * dispatch's registrations are its workflows, a bounded few.
 */
/** How long a dispatch's claims work after its last run completed (main's SCOPE_GRACE_MS). */
const DISPATCH_GRACE_MS = 15 * 60 * 1000;

/**
 * Whether dispatch `ref` is in flight at `now`: sent, and its runs not all completed more than
 * DISPATCH_GRACE_MS ago. What its claims may do (ci-http's runner routes, can.ts's checkout read).
 */
function isLive(sql: SqlStorage, ref: Dispatch.Ref, now: number): boolean {
  if (selectDispatch(sql, ref)?.state !== "sent") return false;
  const endedAt = selectEndedAt(sql, ref);
  return endedAt === null || endedAt >= now - DISPATCH_GRACE_MS;
}

function selectEndedAt(sql: SqlStorage, ref: Dispatch.Ref): number | null {
  const row = sql
    .exec<{ n: number; live: number; last: number }>(
      "SELECT COUNT(*) AS n, COALESCE(SUM(r.status != 'completed'), 0) AS live, COALESCE(MAX(r.updated_at), 0) AS last FROM ci_registrations g JOIN ci_runs r ON r.run_id = g.run_id WHERE g.dispatch_id = ?",
      ref.dispatchId,
    )
    .one();
  return row.n > 0 && row.live === 0 ? row.last : null;
}

function insertRegistration(
  sql: SqlStorage,
  ref: Dispatch.Ref,
  workflowPath: string,
  runId: number,
  attempt: number,
  now: number,
): void {
  sql.exec(
    "INSERT INTO ci_registrations (dispatch_id, workflow_path, run_id, attempt, created_at) VALUES (?, ?, ?, ?, ?)",
    ref.dispatchId,
    workflowPath,
    runId,
    attempt,
    now,
  );
}

/**
 * The dispatch whose work running job `jobId` is: undefined once the job completed, its run was
 * re-run past its attempt, or there's no such job, so a job's report claims end with the job. One
 * indexed read.
 */
function dispatchOfRunning(
  sql: SqlStorage,
  jobId: number,
): Dispatch.Ref | undefined {
  return sql
    .exec<{ dispatchId: string }>(
      "SELECT g.dispatch_id AS dispatchId FROM ci_checks c JOIN ci_runs r ON r.run_id = c.run_id " +
        "JOIN ci_registrations g ON g.run_id = c.run_id AND g.attempt = c.attempt " +
        "WHERE c.check_id = ? AND c.kind = 'job' AND c.attempt = r.attempt AND c.status != 'completed' " +
        "ORDER BY g.created_at LIMIT 1",
      jobId,
    )
    .toArray()[0];
}

/** The dispatch that first registered run `runId`: its first registration's. */
function firstDispatchOf(
  sql: SqlStorage,
  runId: number,
): Dispatch.Val | undefined {
  const row = sql
    .exec<Dispatch.Row>(
      "SELECT " +
        COLUMNS +
        " FROM ci_dispatches WHERE dispatch_id = (SELECT dispatch_id FROM ci_registrations " +
        "WHERE run_id = ? ORDER BY created_at LIMIT 1)",
      runId,
    )
    .toArray()[0];
  return row === undefined ? undefined : fromDispatchRow(row);
}

/**
 * Run `runId`'s re-run dispatch that hasn't registered yet, made since the run's last registration
 * (pending, sent and not yet registered, or ended without registering: refused or failed), or
 * undefined. Two index seeks.
 */
function rerunWaiting(
  sql: SqlStorage,
  runId: number,
): Dispatch.Val | undefined {
  const row = sql
    .exec<Dispatch.Row>(
      "SELECT " +
        COLUMNS +
        " FROM ci_dispatches d WHERE rerun_of = ?1 AND state != 'cancelled' AND NOT EXISTS " +
        "(SELECT 1 FROM ci_registrations g WHERE g.dispatch_id = d.dispatch_id) " +
        // Only since the run's last registration: an older one that never started is history.
        "AND created_at >= COALESCE((SELECT MAX(created_at) FROM ci_registrations WHERE run_id = ?1), 0) " +
        "ORDER BY created_at DESC LIMIT 1",
      runId,
    )
    .toArray()[0];
  return row === undefined ? undefined : fromDispatchRow(row);
}

/**
 * Arm the one ci/dispatch for `due` unless one is armed for no later. True when the caller must
 * enqueue it: the mark and the message are written in the same transaction.
 */
function arm(sql: SqlStorage, due: number): boolean {
  const armed = selectArmed(sql);
  if (armed !== null && armed <= due) return false;
  sql.exec(
    "INSERT INTO ci_dispatch_armed (id, due) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET due = excluded.due",
    due,
  );
  return true;
}

/** When the armed ci/dispatch is due, or null when none is armed. */
function selectArmed(sql: SqlStorage): number | null {
  return (
    sql
      .exec<{ due: number }>("SELECT due FROM ci_dispatch_armed WHERE id = 1")
      .toArray()[0]?.due ?? null
  );
}

/** The queued ci/dispatch has started: the next one is armed afresh. */
function disarm(sql: SqlStorage): void {
  sql.exec("DELETE FROM ci_dispatch_armed WHERE id = 1");
}

export {
  isGroupRef,
  selectGroup,
  DISPATCH_GRACE_MS,
  isLive,
  MAX_ERROR,
  insertDispatch as insert,
  selectDispatch as select,
  selectDue,
  selectNextDue,
  markSent,
  selectOpenRuns,
  markRetry,
  markEnded,
  arm,
  selectArmed,
  disarm,
  registeredRun,
  registeredRunAnyAttempt,
  selectEndedAt,
  insertRegistration,
  dispatchOfRunning,
  firstDispatchOf,
  rerunWaiting,
};
