// The actor queue's table (do-convention.md §2). Every statement here is synchronous, so a caller
// enqueues inside the transaction of the change that causes the work: the work is durable exactly
// when its cause is.
import queue0001 from "../../migrations/queue/0001-queue.sql";
import type { Migration } from "../migrate";
import { type Claimed, type Message, PRIORITY_BACKGROUND } from "./queue";

export const migrations: readonly Migration[] = [
  { aspect: "queue", version: 1, name: "queue", sql: queue0001 },
];

/**
 * Queue `m` under `key`, due at `at` (now by default). If one of its type and key already waits
 * unclaimed, this coalesces into it: its due time and priority only move sooner, and its payload
 * stays (a message is a pointer; what it points at is in the aspect's tables). A message already
 * claimed, running now, doesn't count: this queues a new one after it, so a cause that arrives
 * while its work runs is never lost.
 */
export function enqueue(
  sql: SqlStorage,
  m: Message,
  o: { key: string; at: number; priority?: number },
): void {
  sql.exec(
    `INSERT INTO queue (type, key, payload, priority, scheduled) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (type, key) WHERE claimed_at IS NULL DO UPDATE SET
       scheduled = MIN(scheduled, excluded.scheduled), priority = MIN(priority, excluded.priority)`,
    m.type,
    o.key,
    JSON.stringify(m),
    o.priority ?? PRIORITY_BACKGROUND,
    o.at,
  );
}

/** The next message due by `now`, marked claimed; undefined when none is. */
export function claim(sql: SqlStorage, now: number): Claimed | undefined {
  const r = sql
    .exec<{
      id: number;
      type: string;
      key: string;
      payload: string;
      attempts: number;
    }>(
      `UPDATE queue SET claimed_at = ? WHERE id = (
         SELECT id FROM queue WHERE claimed_at IS NULL AND scheduled <= ?
         ORDER BY priority, scheduled, id LIMIT 1)
       RETURNING id, type, key, payload, attempts`,
      now,
      now,
    )
    .toArray()[0];
  if (r === undefined) return undefined;
  const payload: unknown = JSON.parse(r.payload);
  if (
    typeof payload !== "object" ||
    payload === null ||
    !("type" in payload) ||
    typeof payload.type !== "string"
  )
    throw new Error(`queue: message ${r.id} has no type`);
  return { ...r, payload: { ...payload, type: payload.type } };
}

/** Done: the claimed message goes. */
export function ack(sql: SqlStorage, id: number): void {
  sql.exec("DELETE FROM queue WHERE id = ?", id);
}

/**
 * Put a claimed message back, due at `at`: after a failure (`failed`, its attempts counted) or
 * because the drain stopped before it (its attempts not). If another of its type and key was
 * queued while it ran, the two are one: the earlier time stands, and this row goes.
 */
export function release(
  sql: SqlStorage,
  id: number,
  at: number,
  failed: boolean,
): void {
  const row = sql
    .exec<{ type: string; key: string; attempts: number }>(
      "SELECT type, key, attempts FROM queue WHERE id = ?",
      id,
    )
    .toArray()[0];
  if (row === undefined) return;
  const attempts = row.attempts + (failed ? 1 : 0);
  const other = sql
    .exec<{ id: number }>(
      "SELECT id FROM queue WHERE type = ? AND key = ? AND claimed_at IS NULL",
      row.type,
      row.key,
    )
    .toArray()[0];
  if (other !== undefined) {
    // The one queued meanwhile keeps its own time unless this one's is sooner, and carries the
    // failures, so backoff isn't reset by a fresh cause.
    sql.exec(
      "UPDATE queue SET scheduled = MIN(scheduled, ?), attempts = MAX(attempts, ?) WHERE id = ?",
      at,
      attempts,
      other.id,
    );
    sql.exec("DELETE FROM queue WHERE id = ?", id);
    return;
  }
  sql.exec(
    "UPDATE queue SET claimed_at = NULL, scheduled = ?, attempts = ? WHERE id = ?",
    at,
    attempts,
    id,
  );
}

/**
 * Claims left by a drain that didn't finish (the object was reset mid-message): the alarm isn't
 * re-entrant, so at the start of a drain every claim is stale. They're put back, due now, their
 * attempts counted.
 */
export function releaseStale(sql: SqlStorage, now: number): void {
  for (const { id } of sql
    .exec<{ id: number }>("SELECT id FROM queue WHERE claimed_at IS NOT NULL")
    .toArray())
    release(sql, id, now, true);
}

/** When the next unclaimed message is due; undefined when the queue is empty. */
export function nextDue(sql: SqlStorage): number | undefined {
  return (
    sql
      .exec<{ t: number | null }>(
        "SELECT MIN(scheduled) AS t FROM queue WHERE claimed_at IS NULL",
      )
      .one().t ?? undefined
  );
}

/** How many wait unclaimed, for a type (and key): tests hold each type to its cap of one per key. */
export function pending(sql: SqlStorage, type: string, key?: string): number {
  return key === undefined
    ? sql
        .exec<{
          n: number;
        }>(
          "SELECT COUNT(*) AS n FROM queue WHERE type = ? AND claimed_at IS NULL",
          type,
        )
        .one().n
    : sql
        .exec<{
          n: number;
        }>(
          "SELECT COUNT(*) AS n FROM queue WHERE type = ? AND key = ? AND claimed_at IS NULL",
          type,
          key,
        )
        .one().n;
}
