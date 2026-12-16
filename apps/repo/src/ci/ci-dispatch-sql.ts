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
 * A group's dispatch ends before it started anything: pending, or sent with no run registered (the
 * runner's registration then answers 404, and it starts nothing). Whether it ended.
 */
function cancelUnstarted(
  sql: SqlStorage,
  ref: Dispatch.Ref,
  why: string,
): boolean {
  const ended =
    sql.exec(
      "UPDATE ci_dispatches SET state = 'cancelled', next_at = NULL, error = ? WHERE dispatch_id = ? AND " +
        "(state = 'pending' OR (state = 'sent' AND NOT EXISTS " +
        "(SELECT 1 FROM ci_registrations WHERE dispatch_id = ?)))",
      why.slice(0, MAX_ERROR),
      ref.dispatchId,
      ref.dispatchId,
    ).rowsWritten > 0;
  if (ended) unwatch(sql, ref);
  return ended;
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

/**
 * How much CI this repository has in flight, at most `cap`: its runs not yet completed (the kept
 * counts, ci_run_counts: one row read), and the dispatches sent since `since` that no run registered
 * yet (a runner took them and hasn't said what they run: ci_dispatches_sent, at most `cap` rows).
 */
function countInFlight(sql: SqlStorage, since: number, cap: number): number {
  const runs = sql
    .exec<{ n: number }>(
      "SELECT COALESCE(SUM(n), 0) AS n FROM ci_run_counts WHERE dim = 'status' AND value != 'completed'",
    )
    .one().n;
  if (runs >= cap) return cap;
  const unregistered = sql
    .exec<{ n: number }>(
      "SELECT COUNT(*) AS n FROM (SELECT 1 FROM ci_dispatches d WHERE d.state = 'sent' AND d.sent_at > ? " +
        "AND NOT EXISTS (SELECT 1 FROM ci_registrations r WHERE r.dispatch_id = d.dispatch_id) LIMIT ?)",
      since,
      cap - runs,
    )
    .one().n;
  return runs + unregistered;
}

/** When the next pending dispatch is due, or null when none is pending. */
function selectNextDue(sql: SqlStorage): number | null {
  return sql
    .exec<{ next: number | null }>(
      "SELECT MIN(next_at) AS next FROM ci_dispatches WHERE state = 'pending'",
    )
    .one().next;
}

/** The Runner took it, and the Repo waits to hear from it (ci/0019). Only a pending dispatch moves. */
function markSent(sql: SqlStorage, ref: Dispatch.Ref, now: number): void {
  const moved = sql.exec(
    "UPDATE ci_dispatches SET state = 'sent', sent_at = ?, next_at = NULL, error = NULL " +
      "WHERE dispatch_id = ? AND state = 'pending'",
    now,
    ref.dispatchId,
  ).rowsWritten;
  if (moved > 0)
    sql.exec(
      "INSERT INTO ci_dispatch_watch (dispatch_id, seen_at) VALUES (?, ?) " +
        "ON CONFLICT (dispatch_id) DO UPDATE SET seen_at = excluded.seen_at",
      ref.dispatchId,
      now,
    );
}

/** How often hearing from a runner is written down: a job reports every 30 s, its logs more. */
const SEEN_EVERY_MS = 60_000;

/** The dispatch's runner was heard from at `now` (a write at most every SEEN_EVERY_MS). */
function markSeen(sql: SqlStorage, ref: Dispatch.Ref, now: number): void {
  sql.exec(
    "UPDATE ci_dispatch_watch SET seen_at = ? WHERE dispatch_id = ? AND seen_at < ?",
    now,
    ref.dispatchId,
    now - SEEN_EVERY_MS,
  );
}

/** The watched dispatches not heard from since `before`, the longest silent first, at most `limit`. */
function selectSilent(
  sql: SqlStorage,
  before: number,
  limit: number,
): Dispatch.Ref[] {
  return sql
    .exec<{ dispatchId: string }>(
      "SELECT dispatch_id AS dispatchId FROM ci_dispatch_watch WHERE seen_at < ? ORDER BY seen_at LIMIT ?",
      before,
      limit,
    )
    .toArray();
}

/** When the longest silent watched dispatch was last heard from, or null when none is watched. */
function selectFirstSeen(sql: SqlStorage): number | null {
  return sql
    .exec<{ seen: number | null }>(
      "SELECT MIN(seen_at) AS seen FROM ci_dispatch_watch",
    )
    .one().seen;
}

function unwatch(sql: SqlStorage, ref: Dispatch.Ref): void {
  sql.exec(
    "DELETE FROM ci_dispatch_watch WHERE dispatch_id = ?",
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

/** A sent dispatch whose runner went silent with its work unfinished: failed, its claims ended. */
function markLost(sql: SqlStorage, ref: Dispatch.Ref, error: string): void {
  sql.exec(
    "UPDATE ci_dispatches SET state = 'failed', error = ? WHERE dispatch_id = ? AND state = 'sent'",
    error.slice(0, MAX_ERROR),
    ref.dispatchId,
  );
}

/**
 * The Runner didn't take a dispatch handed over to it (markSent before the call): pending again.
 * Not when the runner registered runs for it meanwhile, which means it took it. Whether it moved.
 */
function unsend(sql: SqlStorage, ref: Dispatch.Ref): boolean {
  const moved = sql.exec(
    "UPDATE ci_dispatches SET state = 'pending', sent_at = NULL WHERE dispatch_id = ? AND state = 'sent' " +
      "AND NOT EXISTS (SELECT 1 FROM ci_registrations WHERE dispatch_id = ?)",
    ref.dispatchId,
    ref.dispatchId,
  ).rowsWritten;
  // Not sent, so no runner to wait for (ci/0019).
  if (moved > 0) unwatch(sql, ref);
  return moved > 0;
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

/** The run registered for (dispatch, workflow), if one was. */
function selectRegistration(
  sql: SqlStorage,
  ref: Dispatch.Ref,
  workflowPath: string,
): number | undefined {
  return sql
    .exec<{ runId: number }>(
      "SELECT run_id AS runId FROM ci_registrations WHERE dispatch_id = ? AND workflow_path = ?",
      ref.dispatchId,
      workflowPath,
    )
    .toArray()[0]?.runId;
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
  cancelUnstarted,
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
  unsend,
  markSeen,
  markLost,
  selectSilent,
  selectFirstSeen,
  selectOpenRuns,
  unwatch,
  markRetry,
  markEnded,
  arm,
  selectArmed,
  disarm,
  selectRegistration,
  registeredRun,
  registeredRunAnyAttempt,
  selectEndedAt,
  countInFlight,
  insertRegistration,
  dispatchOfRunning,
  firstDispatchOf,
  rerunWaiting,
};
