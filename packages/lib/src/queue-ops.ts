// A Domain's actor queue: the drain and the alarm schedule (the owner's backend-actor). The
// composing Domain's alarm calls drain with its Context, its receiver (the prefix dispatch over its
// aspects' messages), its policies, and whether the runtime is retrying the alarm; its fetch handler
// and alarm end in scheduleNextAlarm.
//
// Interleaving
// - await receive (drainQueue): the alarm isn't re-entrant, so no other message runs meanwhile;
//   requests do, and may enqueue: a trigger for the message running is held in memory and runs it
//   again after (queue-sql.ts). A request's tail leaves the alarm alone while a drain runs, so a
//   drain that dies is retried by the runtime (which retries only an alarm nobody has moved since).
// - await getAlarm / setAlarm / deleteAlarm (scheduleNextAlarm): storage calls, which keep the input
//   gate shut; nothing runs between them.
import type { SqlStorage } from "@cloudflare/workers-types";
import { isNamed } from "./domain-fetch.ts";
import type * as Queue from "./queue.ts";
import { RETRY } from "./queue.ts";
import * as QueueSql from "./queue-sql.ts";
import { meterPart } from "./row-meter-part.ts";

/** At most this many messages a drain, whatever their cost: a free message still takes time. */
const QUEUE_DRAIN_MAX = 50;

/** How long an alarm already due is trusted to arrive before it's set again. */
const ALARM_GRACE_MS = 10_000;

/** How long a message that can never fit an invocation's budget is held between its loud logs. */
const OVER_BUDGET_HOLD_MS = 5 * 60_000;

/**
 * How long a message of a type this code doesn't know waits between looks (queue.ts, unknown types):
 * kept, never dropped, so the code that knows it runs it; a look costs a claim and a log line.
 */
const UNKNOWN_HOLD_MS = 6 * 60 * 60_000;

/**
 * How long a must-not-be-lost message that has failed every attempt waits between its tries after
 * them: kept, never dropped (its receiver is meant never to throw, so one that does is a bug a deploy
 * fixes), and off its lane's hold, so the rest of its aspect runs meanwhile.
 */
const STUCK_HOLD_MS = 6 * 60 * 60_000;

/** Put a message of a type this code doesn't know off, off its lane's hold, and say so loudly. */
function keepUnknown(
  context: Queue.Context,
  message: Queue.Claimed<Queue.Message>,
  entity: string,
  until: number,
): void {
  QueueSql.postpone(context.sql, message, until);
  console.error(
    `NEVER RUNS ${entity} ${message.type} #${String(message.messageId)}: no receiver here knows its type. Kept, and looked at again in ${String(UNKNOWN_HOLD_MS / 3_600_000)} hours, until code that knows it is deployed.`,
  );
}

/** What a drain runs messages with. */
interface QueueDrainParams<C extends Queue.Context, M extends Queue.Message> {
  /** Names the object in logs: `repo:acme/web`. */
  readonly entity: string;
  /** The composing Domain's receiver: dispatch by prefix to the owning aspect. */
  readonly receive: (
    access: Queue.ReceiveAccess<C>,
    message: M,
  ) => Promise<void>;
  readonly policies: Queue.Policies<M>;
  /** Undefined: Date.now. */
  readonly now?: (() => number) | undefined;
  /**
   * The subrequests this invocation has left (the Worker's budget counter): the drain runs a
   * message only when its type's cost fits. A parameter, so the library depends on no Worker's
   * counter (architect, 2026-12-14).
   */
  readonly budgetLeft: () => number;
  /**
   * The whole invocation's budget, when it has one (drainBudget). A message whose type costs more can
   * never run in any invocation: it's held OVER_BUDGET_HOLD_MS at a time and logged as an error, never
   * dropped, so the deploy that fixes its cost runs it.
   */
  readonly budget?: number | undefined;
  /** The wait before a failed message's next attempt, from its attempts and its type's retry policy. */
  readonly retryAfter: (attempts: number, retry: Queue.Retry) => number;
  /**
   * The runtime is retrying this alarm (its AlarmInvocationInfo.isRetry): the last invocation may have
   * died mid-message. Each message's attempt is then written before it runs, so one that kills its
   * invocation every time is counted, and dropped at its last attempt like one that throws. An alarm
   * that isn't retried writes nothing to claim.
   */
  readonly retrying?: boolean | undefined;
}

/**
 * How a drain ended. A lane held by its backoff, or work scheduled later, is neither: the alarm says
 * when the drain next has something to do (scheduleNextAlarm).
 */
interface QueueDrained {
  /** Messages done. */
  readonly done: number;
  /** Messages dropped at their last attempt, logged. */
  readonly dropped: number;
  /** Whether it stopped with a message due now that it didn't run (its budget or its cap). */
  readonly more: boolean;
}

/** What failed, for the log line: the object, the message, its attempts, and the error. */
interface QueueFailure {
  readonly entity: string;
  /** Its type's kind; undefined for a type the running code doesn't know. */
  readonly kind: Queue.Kind | undefined;
  readonly type: string;
  readonly messageId: number;
  readonly attempts: number;
  readonly error: unknown;
}

function describeQueueFailure(f: QueueFailure): string {
  return (
    (f.kind ?? "unknown-type") +
    " queue " +
    f.entity +
    ": " +
    f.type +
    " #" +
    String(f.messageId) +
    " (attempt " +
    String(f.attempts) +
    "): " +
    (f.error instanceof Error ? f.error.message : String(f.error))
  );
}

/** How a failed message is held: its type's retry policy, the backoff, and the time. */
interface QueueHold {
  readonly retry: Queue.Retry;
  readonly retryAfter: (attempts: number, retry: Queue.Retry) => number;
  readonly now: number;
}

/**
 * A message that has failed its `failure.attempts`th attempt: held, with its lane, with backoff, until
 * its type's last. Then a may-be-dropped message is dropped and logged loudly; a must-not-be-lost one
 * is kept, never dropped: off its lane's hold, tried again every STUCK_HOLD_MS, and logged STUCK at
 * each failure, until a deploy that fixes its receiver runs it. Whether it was dropped (a message
 * asked for again since it first failed runs once more for those asks instead: queue-sql.ts drop).
 */
function failQueueMessage(
  sql: SqlStorage,
  claimed: Queue.Claimed<Queue.Message>,
  failure: QueueFailure,
  hold: QueueHold,
): boolean {
  const { retry, now } = hold;
  if (
    failure.attempts >= retry.attempts &&
    failure.kind === "must-not-be-lost"
  ) {
    QueueSql.postpone(sql, claimed, now + STUCK_HOLD_MS, failure.attempts);
    console.error(
      "STUCK " +
        describeQueueFailure(failure) +
        ` (must not be lost: kept, and tried again in ${String(STUCK_HOLD_MS / 3_600_000)} hours)`,
      failure.error,
    );
    return false;
  }
  if (failure.attempts >= retry.attempts) {
    const gone = QueueSql.drop(sql, claimed, now);
    console.error(
      "DROPPED " +
        describeQueueFailure(failure) +
        (gone ? "" : " (asked for again since: it runs once more for that)"),
      failure.error,
    );
    return true;
  }
  QueueSql.hold(sql, claimed, {
    until: now + hold.retryAfter(failure.attempts, retry),
    attempts: failure.attempts,
  });
  console.warn("held " + describeQueueFailure(failure));
  return false;
}

/**
 * Run the queue's messages in order, one at a time, while the invocation's subrequest budget covers
 * the next one's declared cost (githost's departure from the skill's unbounded loop: the charter fixes
 * each invocation's subrequests). A receiver that throws holds its message's lane, its aspect, with
 * backoff until its type's last attempt, when it's dropped and logged loudly; the drain goes on with
 * the other lanes. A subrequest budget overrun is a design error, not the message's failure: the
 * message goes back unrun and the overrun propagates.
 */
async function drainQueue<C extends Queue.Context, M extends Queue.Message>(
  context: C,
  params: QueueDrainParams<C, M>,
): Promise<QueueDrained> {
  const now = params.now ?? Date.now;
  const memory = QueueSql.memory(context.sql);
  const policyOf = (type: string): Queue.TypePolicy | undefined =>
    Object.hasOwn(params.policies, type)
      ? params.policies[type as M["type"]]
      : undefined;
  // The alarm that runs this is spent: what's stored after it is what this drain's tail sets.
  memory.armed = null;
  memory.draining = true;
  let done = 0;
  let dropped = 0;
  try {
    for (let i = 0; i < QUEUE_DRAIN_MAX; i++) {
      const { claimed: message } = QueueSql.claim<M>(context.sql, now());
      if (message === undefined) return { done, dropped, more: false };
      // A stored type this code doesn't know (rolled back, or written by a newer version) has no
      // policy: it's kept for code that does, never dropped, and holds nothing else up.
      const policy = policyOf(message.type);
      if (policy === undefined) {
        keepUnknown(context, message, params.entity, now() + UNKNOWN_HOLD_MS);
        continue;
      }
      const retry = policy.retry ?? RETRY;
      if (params.budget !== undefined && policy.cost > params.budget) {
        QueueSql.hold(context.sql, message, {
          until: now() + OVER_BUDGET_HOLD_MS,
          attempts: message.attempts,
        });
        console.error(
          `NEVER RUNS ${params.entity} ${message.type} #${String(message.messageId)}: its type costs ${String(policy.cost)} subrequests, more than an invocation's whole budget of ${String(params.budget)}. Held until code whose cost fits is deployed.`,
        );
        continue;
      }
      if (policy.cost > params.budgetLeft()) {
        QueueSql.unclaim(context.sql);
        memory.next = now();
        return { done, dropped, more: true };
      }
      const attempts = message.attempts + 1;
      if (params.retrying === true) {
        if (message.attempts >= retry.attempts) {
          // Its attempts were all written as they began, and none ended: each invocation died on it.
          const failure: QueueFailure = {
            entity: params.entity,
            kind: policy.kind,
            type: message.type,
            messageId: message.messageId,
            attempts: message.attempts,
            error: new Error("its invocation ended mid-message"),
          };
          if (
            failQueueMessage(context.sql, message, failure, {
              retry,
              retryAfter: params.retryAfter,
              now: now(),
            })
          )
            dropped++;
          continue;
        }
        QueueSql.markAttempt(context.sql, message, {
          until: now() + params.retryAfter(attempts, retry),
          attempts,
        });
      }
      context.activeStream = new AbortController();
      try {
        await meterPart(
          "message " + message.type,
          async () => {
            await params.receive({ context }, message.payload);
            QueueSql.ack(context.sql, message);
          },
          policy.rows,
        );
        done++;
      } catch (error) {
        if (isNamed(error, "SubrequestBudgetExceeded")) {
          QueueSql.unclaim(context.sql);
          throw error;
        }
        // A type its policies list and its receiver doesn't: kept like one with no policy.
        if (isNamed(error, "UnknownQueueMessage")) {
          keepUnknown(context, message, params.entity, now() + UNKNOWN_HOLD_MS);
          continue;
        }
        const failure: QueueFailure = {
          entity: params.entity,
          kind: policy.kind,
          type: message.type,
          messageId: message.messageId,
          attempts,
          error,
        };
        if (
          failQueueMessage(context.sql, message, failure, {
            retry,
            retryAfter: params.retryAfter,
            now: now(),
          })
        )
          dropped++;
      } finally {
        context.activeStream = undefined;
      }
    }
    // The cap: more only if a message is due now (one in a held lane makes the next drain move it).
    const next = QueueSql.nextDue(context.sql);
    memory.next = next;
    return { done, dropped, more: next !== null && next <= now() };
  } catch (error) {
    memory.next = undefined;
    throw error;
  } finally {
    memory.draining = false;
  }
}

/**
 * The tail of every fetch and alarm, in a `finally`: set the alarm from the queue. Due work fires it
 * now, work in a held lane at its hold's end, scheduled work at its time, and an empty queue deletes
 * it so the object can hibernate. `also` is another time the object needs its alarm for (today's
 * `_retention` passes, while a class moves onto the queue; undefined when it has none). Called only
 * on a constructed Domain: the skill's fetch tail runs it only when the context exists.
 *
 * What it reads (MECHANISMS.md §0): nothing, when this wake already knows when the queue is next due
 * (each enqueue and each claim keeps that in memory) and what alarm is stored; otherwise one row per
 * priority, the first of each, and the alarm, once. It calls setAlarm only when the time moves.
 *
 * Two things the runtime does with an alarm that this allows for (workerd's armAlarmHandler; its
 * delivery shows as "canceled" in the logs, and the handler never runs):
 * - It retries an alarm whose invocation died only while the stored alarm is still that one. So a
 *   request's tail leaves the alarm alone while a drain runs: the drain's own tail arms it after.
 * - It cancels a delivery when the alarm has moved since. So one that's due already is left as it
 *   is: moved to now by every request, it would be put off by each.
 */
async function scheduleNextAlarm(
  context: Queue.Context,
  now: number,
  also?: number,
): Promise<void> {
  const memory = QueueSql.memory(context.sql);
  if (memory.draining) return;
  if (memory.next === undefined) {
    // The wake's one look at the queue: its next due, and its held lanes for the drain's claims.
    memory.next = QueueSql.nextDue(context.sql);
    memory.held ??= QueueSql.heldLanes(context.sql);
  }
  const queued = memory.next;
  const at =
    queued === null
      ? also
      : also === undefined
        ? queued
        : Math.min(queued, also);
  // Null is known (none, or the one this alarm's drain spent); undefined is unread this wake.
  if (memory.armed === undefined)
    memory.armed = await context.storage.getAlarm();
  const set = memory.armed;
  if (at === undefined) {
    if (set !== null) {
      await context.storage.deleteAlarm();
      memory.armed = null;
    }
    return;
  }
  const when = Math.max(at, now);
  const arriving = set !== null && set <= now && now - set < ALARM_GRACE_MS;
  if (when === now && arriving) return;
  if (set !== when) {
    await context.storage.setAlarm(when);
    memory.armed = when;
  }
}

/**
 * One alarm's drain held to a fixed number of subrequests, `budget`: each message is charged its
 * type's declared cost as it runs, and the drain stops before a message whose cost no longer fits
 * (the rest wait for the next alarm). The budget is the alarm's declared bound in its Worker's route
 * table, so `limits.subrequests` covers it whatever the queue holds. It must cover every type's
 * cost, or a message of that type would never run: the Worker's tests hold it to that.
 */
function drainBudget<C extends Queue.Context, M extends Queue.Message>(
  budget: number,
  policies: Queue.Policies<M>,
  receive: (access: Queue.ReceiveAccess<C>, message: M) => Promise<void>,
): Pick<QueueDrainParams<C, M>, "receive" | "budgetLeft" | "budget"> {
  const costs = new Map<string, number>(
    Object.entries<Queue.TypePolicy>(policies).map(([type, p]) => [
      type,
      p.cost,
    ]),
  );
  let spent = 0;
  return {
    budget,
    budgetLeft: () => budget - spent,
    receive: async (access, message) => {
      // The drain runs only types with a policy, so every message here has its cost.
      spent += costs.get(message.type) ?? 0;
      await receive(access, message);
    },
  };
}

/** The most any one message type of `policies` declares it costs. */
function maxCost<M extends Queue.Message>(policies: Queue.Policies<M>): number {
  return Math.max(
    0,
    ...Object.values<Queue.TypePolicy>(policies).map((p) => p.cost),
  );
}

export type {
  QueueDrainParams as DrainParams,
  QueueDrained as Drained,
  QueueFailure as Failure,
};
/**
 * Forget what this object's queue holds in memory: after its storage is deleted whole, alarm and
 * all, before it may be constructed again in the same wake.
 */
function forgetQueue(context: Pick<Queue.Context, "sql">): void {
  QueueSql.forget(context.sql);
}

export {
  OVER_BUDGET_HOLD_MS,
  UNKNOWN_HOLD_MS,
  STUCK_HOLD_MS,
  forgetQueue as forget,
  drainQueue as drain,
  drainBudget,
  maxCost,
  scheduleNextAlarm,
  QUEUE_DRAIN_MAX as DRAIN_MAX,
  ALARM_GRACE_MS,
};
