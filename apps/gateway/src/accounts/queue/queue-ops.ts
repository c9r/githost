// The actor queue's drain and alarm scheduling (backend-actor).
//
// The Account DO has one alarm, shared with its event outbox (events/emit.ts), which sets it for
// its own retries. So the queue never moves the alarm later than it is: it arms min(existing,
// wanted), and the alarm handler runs both the outbox and this drain, each re-arming for what it
// still has.
import type {
  DurableObjectStorage,
  SqlStorage,
} from "@cloudflare/workers-types";
import type * as Queue from "./queue";
import { DRAIN_BATCH } from "./queue";
import * as QueueSql from "./queue-sql";

export interface QueueAccess {
  readonly sql: SqlStorage;
  readonly storage: DurableObjectStorage;
}

/** Arm the alarm for the queue's next message, unless it's already set sooner. */
async function scheduleNextAlarm(access: QueueAccess): Promise<void> {
  const next = QueueSql.nextScheduled(access.sql);
  if (next === null) return;
  const current = await access.storage.getAlarm();
  if (current === null || current > next) await access.storage.setAlarm(next);
}

/**
 * Handle up to DRAIN_BATCH ready messages, one at a time, then arm the alarm for what's left.
 * A receiver that throws gets its message rescheduled (a minute on), never lost.
 */
async function drainQueue(
  access: QueueAccess,
  receive: (message: Queue.Message, row: Queue.Row) => Promise<Queue.Receipt>,
): Promise<void> {
  for (let i = 0; i < DRAIN_BATCH; i++) {
    const row = QueueSql.claim(access.sql, Date.now());
    if (row === undefined) break;
    let receipt: Queue.Receipt;
    try {
      receipt = await receive(JSON.parse(row.payload) as Queue.Message, row);
    } catch (e) {
      console.error(
        "account queue: " +
          row.type +
          " #" +
          row.messageId +
          ": " +
          (e as Error).message,
      );
      receipt = { done: false, retryAt: Date.now() + 60_000 };
    }
    if (receipt.done) QueueSql.delete(access.sql, row.messageId);
    else QueueSql.reschedule(access.sql, row.messageId, receipt.retryAt);
  }
  await scheduleNextAlarm(access);
}

export { drainQueue as drain, scheduleNextAlarm };
