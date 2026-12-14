// The actor queue's DO SQL (backend-sql).
import type { SqlStorage, SqlStorageValue } from "@cloudflare/workers-types";
import type { Migration } from "../../migrate";
import migration0001 from "../../../migrations/queue/0001-initial.sql";
import type * as Queue from "./queue";

const queueMigrations: readonly Migration[] = [
  { aspect: "queue", version: 1, name: "initial", sql: migration0001 },
];

const COLUMNS =
  "messageId, type, payload, priority, scheduled, attempts, createdAt";

function enqueueMessage(
  sql: SqlStorage,
  message: Queue.Message,
  o: { priority: number; scheduled?: number },
): Queue.Row {
  const now = Date.now();
  return sql
    .exec<Queue.Row & Record<string, SqlStorageValue>>(
      "INSERT INTO account_queue (type, payload, priority, scheduled, attempts, createdAt) VALUES (?, ?, ?, ?, 0, ?) RETURNING " +
        COLUMNS,
      message.type,
      JSON.stringify(message),
      o.priority,
      o.scheduled ?? now,
      now,
    )
    .one();
}

/** The next ready message, or undefined. */
function claimQueueMessage(
  sql: SqlStorage,
  now: number,
): Queue.Row | undefined {
  return sql
    .exec<Queue.Row & Record<string, SqlStorageValue>>(
      "SELECT " +
        COLUMNS +
        " FROM account_queue WHERE scheduled <= ? ORDER BY priority ASC, scheduled ASC, messageId ASC LIMIT 1",
      now,
    )
    .toArray()[0];
}

function deleteQueueMessage(
  sql: SqlStorage,
  messageId: number,
): Queue.Row | undefined {
  return sql
    .exec<Queue.Row & Record<string, SqlStorageValue>>(
      "DELETE FROM account_queue WHERE messageId = ? RETURNING " + COLUMNS,
      messageId,
    )
    .toArray()[0];
}

function rescheduleQueueMessage(
  sql: SqlStorage,
  messageId: number,
  scheduled: number,
): Queue.Row | undefined {
  return sql
    .exec<Queue.Row & Record<string, SqlStorageValue>>(
      "UPDATE account_queue SET scheduled = ?, attempts = attempts + 1 WHERE messageId = ? RETURNING " +
        COLUMNS,
      scheduled,
      messageId,
    )
    .toArray()[0];
}

/** When the next message is due, or null when the queue is empty. */
function nextScheduled(sql: SqlStorage): number | null {
  return sql
    .exec<{ next: number | null }>(
      "SELECT MIN(scheduled) AS next FROM account_queue",
    )
    .one().next;
}

export {
  queueMigrations as migrations,
  enqueueMessage as enqueue,
  claimQueueMessage as claim,
  deleteQueueMessage as delete,
  rescheduleQueueMessage as reschedule,
  nextScheduled,
};
