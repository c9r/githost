// A Domain's actor queue: its DO SQL (the owner's backend-sql). Append, claim and ack: nothing reads
// the queue for its contents, tests included. Where work must not pile up, the owning aspect keeps a
// mark on its own row ("wake due at", or dirty beside its cursor): a cause sets it, and enqueues only
// when it goes from unset to set, in the same transaction; the handler clears or advances it (a
// may-be-dropped handler, before any await that can fail: queue.ts).
//
// Every statement is synchronous, so a producer enqueues inside the transaction of the change that
// causes the work.
import type { SqlStorage, SqlStorageValue } from "@cloudflare/workers-types";
import migration0001 from "../../migrations/actor/0001-queue.sql";
import type { Migration } from "../migrate";
import type * as Queue from "./queue";

const queueMigrations: readonly Migration[] = [
  { aspect: "actor", version: 1, name: "queue", sql: migration0001 },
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
 * The head of the queue, claimed, its attempt counted as it's claimed (so a claim left by an
 * invocation that died counts too): the first unclaimed message due by `now` in order (priority, due
 * time, then enqueue order). Undefined when nothing is due, or when the head is held: a message whose
 * receiver threw holds everything behind it until its backoff ends.
 */
function claimQueueMessage<M extends Queue.Message>(
  sql: SqlStorage,
  now: number,
): Queue.Claimed<M> | undefined {
  const head = sql
    .exec<{ messageId: number; heldUntil: number | null }>(
      "SELECT messageId, heldUntil FROM actor_queue WHERE claimedAt IS NULL AND scheduled <= ? " +
        "ORDER BY priority ASC, scheduled ASC, messageId ASC LIMIT 1",
      now,
    )
    .toArray()[0];
  if (head === undefined) return undefined;
  if (head.heldUntil !== null && head.heldUntil > now) return undefined;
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
 * Whether this object has the queue's table. A lazy Domain (one a read never constructs, as the
 * Tenant) may not have it yet, and has nothing queued then.
 */
function hasQueueTable(sql: SqlStorage): boolean {
  return (
    sql
      .exec(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'actor_queue'",
      )
      .toArray().length > 0
  );
}

/**
 * When the drain next has something to do, for the alarm (the skill's scheduleNextAlarm): the head's
 * time if one is due (its hold's end when it's held), else the soonest scheduled message; null when
 * the queue is empty or not made yet.
 */
function selectNextQueueDue(sql: SqlStorage, now: number): number | null {
  if (!hasQueueTable(sql)) return null;
  const head = sql
    .exec<{ heldUntil: number | null }>(
      "SELECT heldUntil FROM actor_queue WHERE claimedAt IS NULL AND scheduled <= ? " +
        "ORDER BY priority ASC, scheduled ASC, messageId ASC LIMIT 1",
      now,
    )
    .toArray()[0];
  if (head !== undefined) return Math.max(now, head.heldUntil ?? now);
  return sql
    .exec<{ next: number | null }>(
      "SELECT MIN(scheduled) AS next FROM actor_queue WHERE claimedAt IS NULL",
    )
    .one().next;
}

export type {
  QueueRow as Row,
  QueueReleaseParams as ReleaseParams,
  QueueStaleClaim as StaleClaim,
};
export {
  queueMigrations as migrations,
  enqueueQueueMessage as enqueue,
  claimQueueMessage as claim,
  deleteQueueMessage as delete,
  releaseQueueMessage as release,
  selectStaleQueueClaims as staleClaims,
  hasQueueTable as hasTable,
  selectNextQueueDue as nextDue,
};
