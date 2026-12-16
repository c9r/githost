// A Domain's actor queue: its DO SQL (the owner's backend-sql). Append, claim and ack: nothing reads
// the queue for its contents, tests included. Where work must not pile up, the owning aspect keeps a
// mark on its own row ("wake due at", or dirty beside its cursor): a cause sets it, and enqueues only
// when it goes from unset to set, in the same transaction; the handler clears or advances it (a
// may-be-dropped handler, before any await that can fail: queue.ts).
//
// Every statement is synchronous, so a producer enqueues inside the transaction of the change that
// causes the work.
import type { SqlStorage, SqlStorageValue } from "@cloudflare/workers-types";
import migration0001 from "../migrations/actor/0001-queue.sql";
import migration0002 from "../migrations/actor/0002-lanes.sql";
import type { Migration } from "./migrate.ts";
import type * as Queue from "./queue.ts";

const queueMigrations: readonly Migration[] = [
  { aspect: "actor", version: 1, name: "queue", sql: migration0001 },
  { aspect: "actor", version: 2, name: "lanes", sql: migration0002 },
];

const COLUMNS =
  "messageId, type, payload, priority, scheduled, attempts, heldUntil, claimedAt, createdAt";

/** A queue row as stored. */
interface QueueRow {
  readonly messageId: number;
  readonly type: string;
  readonly payload: string;
  readonly priority: number;
  readonly scheduled: number;
  readonly attempts: number;
  readonly heldUntil: number | null;
  readonly claimedAt: number | null;
  readonly createdAt: number;
}

type QueueRowRecord = QueueRow & Record<string, SqlStorageValue>;

/** Append a message. Its address. */
function enqueueQueueMessage<M extends Queue.Message>(
  sql: SqlStorage,
  message: M,
  params: Queue.EnqueueParams,
): Queue.MessageRef {
  const now = Date.now();
  return sql
    .exec<{ messageId: number }>(
      "INSERT INTO actor_queue (type, payload, priority, scheduled, attempts, createdAt) " +
        "VALUES (?, ?, ?, ?, 0, ?) RETURNING messageId",
      message.type,
      JSON.stringify(message),
      params.priority,
      params.scheduled ?? now,
      now,
    )
    .one();
}

/**
 * Bring a waiting message forward: due by `scheduled`, when it was due later. Found by what it is
 * (its type and payload, as enqueued), for an aspect whose mark says one like it is pending. False
 * when none waits (it's claimed, or gone), so the caller enqueues.
 */
function advanceQueueMessage<M extends Queue.Message>(
  sql: SqlStorage,
  message: M,
  scheduled: number,
): boolean {
  return (
    sql
      .exec(
        "UPDATE actor_queue SET scheduled = MIN(scheduled, ?) " +
          "WHERE type = ? AND payload = ? AND claimedAt IS NULL RETURNING messageId",
        scheduled,
        message.type,
        JSON.stringify(message),
      )
      .toArray().length > 0
  );
}

/**
 * Queue `message` unless one like it waits already (its type and payload, as enqueued), which is
 * brought forward if it was due later, and raised if it was less urgent: for work that covers everything up to when it runs, so one
 * waiting is enough however often it's asked for. The one waiting keeps its place, where replacing it
 * would send it to the back each time, and a queue that's behind would never reach it.
 *
 * - It only moves earlier. So a receiver whose mark says when it's due, run before then, ensures itself
 *   again for that time: the one that would have run then may be the one that just did.
 * - One a receiver threw on is left out: joining it would share its backoff, and its end.
 */
function ensureQueueMessage<M extends Queue.Message>(
  sql: SqlStorage,
  message: M,
  params: Queue.EnqueueParams,
): void {
  const waits = sql
    .exec(
      "UPDATE actor_queue SET scheduled = MIN(scheduled, ?), priority = MIN(priority, ?) " +
        "WHERE type = ? AND payload = ? AND claimedAt IS NULL AND heldUntil IS NULL RETURNING messageId",
      params.scheduled ?? Date.now(),
      params.priority,
      message.type,
      JSON.stringify(message),
    )
    .toArray();
  if (waits.length === 0) enqueueQueueMessage(sql, message, params);
}

/**
 * Queue `message` in place of every one like it still waiting (its type and payload, as enqueued), in
 * the caller's transaction: for an aspect whose mark says when the next is due, where a plain enqueue
 * for sooner would leave the one before it behind. One a receiver threw on stays: it's waiting out
 * its backoff, and replacing it would skip that and forget its attempts.
 */
function replaceQueueMessage<M extends Queue.Message>(
  sql: SqlStorage,
  message: M,
  params: Queue.EnqueueParams,
): void {
  sql.exec(
    "DELETE FROM actor_queue WHERE type = ? AND payload = ? AND claimedAt IS NULL AND heldUntil IS NULL",
    message.type,
    JSON.stringify(message),
  );
  enqueueQueueMessage(sql, message, params);
}

/** A lane none of whose messages is held at `now` (?1): the condition on a row `q`. */
const LANE_FREE =
  "NOT EXISTS (SELECT 1 FROM actor_queue h WHERE h.lane = q.lane AND h.heldUntil > ?1)";

/**
 * The next message, claimed, its attempt counted as it's claimed (so a claim left by an invocation
 * that died counts too): the first unclaimed message due by `now` in order (priority, due time, then
 * enqueue order) whose lane, its aspect, has nothing held. A message whose receiver threw holds its
 * own lane until its backoff ends, and the other lanes go on: no order was ever promised between
 * aspects. Within a lane the order is as before, since the held message is the first of its lane.
 * Undefined when nothing is due in a free lane.
 */
function claimQueueMessage<M extends Queue.Message>(
  sql: SqlStorage,
  now: number,
): Queue.Claimed<M> | undefined {
  const head = sql
    .exec<{ messageId: number; heldUntil: number | null }>(
      "SELECT messageId, heldUntil FROM actor_queue q WHERE claimedAt IS NULL AND scheduled <= ?1 AND " +
        LANE_FREE +
        " ORDER BY priority ASC, scheduled ASC, messageId ASC LIMIT 1",
      now,
    )
    .toArray()[0];
  if (head === undefined) return undefined;
  const row = sql
    .exec<QueueRowRecord>(
      "UPDATE actor_queue SET claimedAt = ?, attempts = attempts + 1 WHERE messageId = ? RETURNING " +
        COLUMNS,
      now,
      head.messageId,
    )
    .one();
  return {
    messageId: row.messageId,
    // Written by enqueueQueueMessage from a message of this Domain's union: taken back at its type
    // (a type the running code doesn't know has no policy, and the drain bounds it: queue.ts).
    type: row.type as M["type"],
    attempts: row.attempts,
    payload: JSON.parse(row.payload) as M,
  };
}

/** Done: the claimed message goes. Its address, if it was there. */
function deleteQueueMessage(
  sql: SqlStorage,
  ref: Queue.MessageRef,
): Queue.MessageRef | undefined {
  return sql
    .exec<{ messageId: number }>(
      "DELETE FROM actor_queue WHERE messageId = ? RETURNING messageId",
      ref.messageId,
    )
    .toArray()[0];
}

/** How a claimed message goes back. */
interface QueueReleaseParams {
  /** Its receiver threw: held, with everything behind it, until this time. Undefined: not held. */
  readonly heldUntil: number | undefined;
  /** Whether it ran: one that never did (the drain stopped before it) has its claim's attempt taken back. */
  readonly ran: boolean;
}

/**
 * Put a claimed message back unclaimed, in its place: after its receiver threw (held), or because the
 * drain stopped before running it (its attempt taken back). Its address, if it was there.
 */
function releaseQueueMessage(
  sql: SqlStorage,
  ref: Queue.MessageRef,
  params: QueueReleaseParams,
): Queue.MessageRef | undefined {
  return sql
    .exec<{ messageId: number }>(
      "UPDATE actor_queue SET claimedAt = NULL, heldUntil = ?, " +
        "attempts = CASE WHEN ? THEN attempts ELSE MAX(0, attempts - 1) END " +
        "WHERE messageId = ? RETURNING messageId",
      params.heldUntil ?? null,
      params.ran ? 1 : 0,
      ref.messageId,
    )
    .toArray()[0];
}

/** A claim left by a drain that didn't finish: its address, its type, and its attempts so far. */
interface QueueStaleClaim extends Queue.MessageRef {
  readonly type: string;
  readonly attempts: number;
}

/**
 * Claims left by a drain that didn't finish (the invocation died mid-message): the alarm isn't
 * re-entrant, so at the start of a drain every claim is stale. Each has its attempt counted already.
 * The drain's own bookkeeping, not a read of what's queued.
 */
function selectStaleQueueClaims(sql: SqlStorage): QueueStaleClaim[] {
  return sql
    .exec<QueueStaleClaim & Record<string, SqlStorageValue>>(
      "SELECT messageId, type, attempts FROM actor_queue WHERE claimedAt IS NOT NULL",
    )
    .toArray();
}

/**
 * When the drain next has something to do, for the alarm (the skill's scheduleNextAlarm): now when a
 * message is due in a free lane, else the soonest of each message's time and its lane's hold's end;
 * null when the queue is empty. A held lane never puts off another's. Called only on a constructed
 * Domain (its init gate applied the migrations).
 */
function selectNextQueueDue(sql: SqlStorage, now: number): number | null {
  const next = sql
    .exec<{ next: number | null }>(
      "SELECT MIN(MAX(q.scheduled, COALESCE((SELECT MAX(h.heldUntil) FROM actor_queue h " +
        "WHERE h.lane = q.lane AND h.heldUntil > ?1), 0))) AS next FROM actor_queue q WHERE claimedAt IS NULL",
      now,
    )
    .one().next;
  return next === null ? null : Math.max(now, next);
}

/**
 * When the oldest claimed message was claimed: one a drain is running now, or one left by a drain
 * that died. Null when none is.
 */
function selectOldestQueueClaim(sql: SqlStorage): number | null {
  return sql
    .exec<{ claimed: number | null }>(
      "SELECT MIN(claimedAt) AS claimed FROM actor_queue WHERE claimedAt IS NOT NULL",
    )
    .one().claimed;
}

/**
 * Whether a message of `type` waits, held or not: for a saga that must not end, and drop it with the
 * object's storage, while another aspect's work it depends on is still being tried.
 */
function selectQueuePending(sql: SqlStorage, type: string): boolean {
  return (
    sql
      .exec<{ one: number }>(
        "SELECT 1 AS one FROM actor_queue WHERE type = ? LIMIT 1",
        type,
      )
      .toArray().length > 0
  );
}

export type {
  QueueRow as Row,
  QueueReleaseParams as ReleaseParams,
  QueueStaleClaim as StaleClaim,
};
export {
  queueMigrations as migrations,
  advanceQueueMessage as advance,
  enqueueQueueMessage as enqueue,
  ensureQueueMessage as ensure,
  replaceQueueMessage as replace,
  claimQueueMessage as claim,
  deleteQueueMessage as delete,
  releaseQueueMessage as release,
  selectStaleQueueClaims as staleClaims,
  selectNextQueueDue as nextDue,
  selectOldestQueueClaim as oldestClaim,
  selectQueuePending as pending,
};
