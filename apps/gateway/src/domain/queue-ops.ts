// The actor queue's drain and the tail that arms the alarm (do-convention.md §2; the owner's
// backend-actor skill, with githost's departures: the drain is bounded by the invocation's
// subrequest budget, using each type's declared cost).
//
// Interleaving
// - await receive (drain): the alarm isn't re-entrant, so no other message runs meanwhile; requests
//   do, and may enqueue. After: the claimed row is acked or released by id, and release merges it
//   with one of its type and key queued meanwhile (queue-sql.ts), so nothing queued is lost.
// - await getAlarm / setAlarm / deleteAlarm (arm): storage calls, which keep the input gate shut;
//   nothing runs between them.
import { budgetLeft } from "../budget";
import { isNamed } from "../crossed";
import { retryAfter } from "../retention";
import { type MessageTypes, RETRY_DEFAULT } from "./queue";
import * as QueueSql from "./queue-sql";

/** What the drain did, for its caller and tests. */
export interface Drained {
  /** Messages acked. */
  readonly done: number;
  /** Messages that threw, put back with backoff. */
  readonly failed: number;
  /** Whether it stopped with messages due (budget or the round's cap): the tail arms for now. */
  readonly more: boolean;
}

/** At most this many messages a drain, whatever their cost (a free message still takes time). */
export const DRAIN_MAX = 50;

/**
 * Run due messages in order (priority, then due time), one at a time, while the invocation's
 * subrequest budget covers the next one's declared cost. A message that throws is put back with
 * its type's backoff, and the next one runs: one failure holds up only its own key. A subrequest
 * budget overrun is a design error, not a failure: it is put back uncounted and rethrown.
 */
export async function drain<C>(
  sql: SqlStorage,
  ctx: C,
  types: MessageTypes<C>,
  now: () => number = Date.now,
): Promise<Drained> {
  QueueSql.releaseStale(sql, now());
  let done = 0;
  let failed = 0;
  for (let i = 0; i < DRAIN_MAX; i++) {
    const m = QueueSql.claim(sql, now());
    if (m === undefined) return { done, failed, more: false };
    const t = types[m.type];
    if (t === undefined) {
      // A type this code doesn't know (rolled back, or a payload from a newer version): kept,
      // and tried again with backoff, never dropped silently.
      console.error(`queue: no receiver for ${m.type}; kept`);
      QueueSql.release(
        sql,
        m.id,
        now() + retryAfter(m.attempts + 1, RETRY_DEFAULT),
        true,
      );
      failed++;
      continue;
    }
    if (t.cost > budgetLeft()) {
      QueueSql.release(sql, m.id, now(), false);
      return { done, failed, more: true };
    }
    try {
      await t.receive(ctx, m.payload as never);
      QueueSql.ack(sql, m.id);
      done++;
    } catch (e) {
      if (isNamed(e, "SubrequestBudgetExceeded")) {
        QueueSql.release(sql, m.id, now(), false);
        throw e;
      }
      console.error(
        `queue ${m.type} ${m.key}: ${e instanceof Error ? e.message : String(e)}`,
      );
      QueueSql.release(
        sql,
        m.id,
        now() + retryAfter(m.attempts + 1, t.retry ?? RETRY_DEFAULT),
        true,
      );
      failed++;
    }
  }
  return { done, failed, more: QueueSql.nextDue(sql) !== undefined };
}

/**
 * The tail of every invocation (the edge's fetch, the alarm): set the alarm from the queue's state.
 * Due work fires it now, scheduled work at its time, and an empty queue deletes it so the object
 * can hibernate. `also` is another time the object needs its alarm for (today's `_retention`
 * passes, while a class moves onto the queue); undefined when it has none.
 */
export async function arm(
  storage: DurableObjectStorage,
  sql: SqlStorage,
  now: number,
  also?: number,
): Promise<void> {
  const q = QueueSql.nextDue(sql);
  const at =
    q === undefined ? also : also === undefined ? q : Math.min(q, also);
  const set = await storage.getAlarm();
  if (at === undefined) {
    if (set !== null) await storage.deleteAlarm();
    return;
  }
  const when = Math.max(at, now);
  if (set !== when) await storage.setAlarm(when);
}
