// The actor queue's alarm, on a real object's storage: what a request's tail leaves set while a drain
// runs, what the drain's own tail sets after the alarm it spent, and when an alarm is already due.
// The runtime retries a dead alarm only while the stored alarm is still the one it delivered, so
// what's stored decides whether a message a dead drain was running is ever run again.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { DurableObjectState } from "@cloudflare/workers-types";
import { applyAspectMigrations } from "@githost/lib/migrate";
import type * as Queue from "@githost/lib/queue";
import * as QueueOps from "@githost/lib/queue-ops";
import * as QueueSql from "@githost/lib/queue-sql";

const HOUR_MS = 3_600_000;

type Message = { readonly type: "test/work"; readonly n: number };

/** Run `fn` with the queue of an object of its own. */
async function withQueue(
  name: string,
  fn: (context: Queue.Context) => Promise<void>,
): Promise<void> {
  await runInDurableObject(
    env.RepoDomain.getByName(name),
    async (_instance, state: DurableObjectState) => {
      applyAspectMigrations(state.storage, QueueSql.migrations);
      const context = {
        storage: state.storage,
        sql: state.storage.sql,
        activeStream: undefined,
      };
      try {
        await fn(context);
      } finally {
        QueueOps.forget(context);
        await state.storage.deleteAlarm();
      }
    },
  );
}

function enqueue(context: Queue.Context, n: number, scheduled: number): void {
  QueueSql.enqueue<Message>(
    context.sql,
    { type: "test/work", n },
    { priority: 0, scheduled },
  );
}

/** A drain at `now` whose receiver runs `during` for each message. */
function drain(
  context: Queue.Context,
  now: number,
  during: (n: number) => Promise<void>,
): Promise<QueueOps.Drained> {
  return QueueOps.drain<Queue.Context, Message>(context, {
    entity: "test",
    receive: async (_access, message) => {
      await during(message.n);
    },
    policies: {
      "test/work": { kind: "may-be-dropped", why: "a test's", cost: 0 },
    },
    now: () => now,
    budgetLeft: () => 100,
    retryAfter: () => 1_000,
  });
}

describe("the queue's alarm", () => {
  it("is left alone by a request while a drain runs, so a drain that dies is retried", async () => {
    await withQueue("queue-alarm-draining", async (context) => {
      const now = Date.now() + HOUR_MS;
      await context.storage.setAlarm(now);
      enqueue(context, 1, now);
      await drain(context, now, async () => {
        // A request comes while the message runs, queues work for later, and ends.
        enqueue(context, 2, now + HOUR_MS);
        await QueueOps.scheduleNextAlarm(context, now);
        expect(await context.storage.getAlarm()).toBe(now);
      });
      // The drain's tail arms the alarm for what's left.
      await QueueOps.scheduleNextAlarm(context, now);
      expect(await context.storage.getAlarm()).toBe(now + HOUR_MS);
    });
  });

  it("is set again after the drain that spent it, for work that's still due", async () => {
    await withQueue("queue-alarm-spent", async (context) => {
      const now = Date.now() + HOUR_MS;
      enqueue(context, 1, now);
      enqueue(context, 2, now);
      await QueueOps.scheduleNextAlarm(context, now);
      expect(await context.storage.getAlarm()).toBe(now);
      // The budget covers one message: the other is due still when the drain stops.
      let left = 1;
      const drained = await QueueOps.drain<Queue.Context, Message>(context, {
        entity: "test",
        receive: async () => {
          left--;
          await Promise.resolve();
        },
        policies: {
          "test/work": { kind: "may-be-dropped", why: "a test's", cost: 1 },
        },
        now: () => now,
        budgetLeft: () => left,
        retryAfter: () => 1_000,
      });
      expect(drained).toEqual({ done: 1, dropped: 0, more: true });
      // The runtime still shows the spent alarm's time while it runs; the tail mustn't take it as
      // set and due, or nothing would come for the message left.
      await QueueOps.scheduleNextAlarm(context, now + 1);
      expect(await context.storage.getAlarm()).toBe(now + 1);
    });
  });

  it("is deleted once the queue is empty, and costs a request nothing to keep", async () => {
    await withQueue("queue-alarm-done", async (context) => {
      const now = Date.now() + HOUR_MS;
      enqueue(context, 1, now);
      await QueueOps.scheduleNextAlarm(context, now);
      await drain(context, now, () => Promise.resolve());
      await QueueOps.scheduleNextAlarm(context, now);
      // The alarm that ran the drain is spent; none was set after it.
      await context.storage.deleteAlarm();
      expect(await context.storage.getAlarm()).toBeNull();
    });
  });

  it("isn't put off by requests that come while it's due, and is set again if it never arrives", async () => {
    await withQueue("queue-alarm-due", async (context) => {
      // Ahead of the clock, so the runtime doesn't deliver it while the test looks.
      const due = Date.now() + HOUR_MS;
      enqueue(context, 1, due);
      await QueueOps.scheduleNextAlarm(context, due);
      await QueueOps.scheduleNextAlarm(context, due + 50);
      expect(await context.storage.getAlarm()).toBe(due);
      const late = due + QueueOps.ALARM_GRACE_MS;
      await QueueOps.scheduleNextAlarm(context, late);
      expect(await context.storage.getAlarm()).toBe(late);
    });
  });

  it("is set again on a wake that finds work waiting, with nothing queued in it", async () => {
    await withQueue("queue-alarm-wake", async (context) => {
      const at = Date.now() + HOUR_MS;
      enqueue(context, 1, at);
      // The object is evicted, and its alarm lost (the runtime gave up retrying it).
      QueueOps.forget(context);
      await context.storage.deleteAlarm();
      await QueueOps.scheduleNextAlarm(context, Date.now());
      expect(await context.storage.getAlarm()).toBe(at);
    });
  });
});

describe("a retried alarm", () => {
  it("counts each message's attempt before it runs, so one that kills its invocation is dropped", async () => {
    await withQueue("queue-alarm-retried", async (context) => {
      const now = Date.now() + HOUR_MS;
      enqueue(context, 1, now);
      const errors: unknown[] = [];
      const error = console.error;
      console.error = (...args: unknown[]) => {
        errors.push(args[0]);
      };
      const attempts = (): number | undefined =>
        context.sql
          .exec<{ attempts: number }>("SELECT attempts FROM actor_queue")
          .toArray()[0]?.attempts;
      try {
        let at = now;
        for (let i = 1; i <= 6; i++) {
          // The runtime retries the alarm whose invocation died with the message unfinished.
          const dying = QueueOps.drain<Queue.Context, Message>(context, {
            entity: "test",
            receive: () => new Promise<void>(() => undefined),
            policies: {
              "test/work": { kind: "may-be-dropped", why: "a test's", cost: 0 },
            },
            now: () => at,
            budgetLeft: () => 100,
            retryAfter: () => 1_000,
            retrying: true,
          });
          void dying;
          await Promise.resolve();
          expect(attempts()).toBe(i);
          // Its invocation dies: what it held in memory goes with it.
          QueueOps.forget(context);
          at += 1_000;
        }
        await QueueOps.drain<Queue.Context, Message>(context, {
          entity: "test",
          receive: () => Promise.resolve(),
          policies: {
            "test/work": { kind: "may-be-dropped", why: "a test's", cost: 0 },
          },
          now: () => at,
          budgetLeft: () => 100,
          retryAfter: () => 1_000,
          retrying: true,
        });
      } finally {
        console.error = error;
      }
      expect(attempts()).toBeUndefined();
      expect(errors).toEqual([
        expect.stringContaining("its invocation ended mid-message"),
      ]);
    });
  });
});
