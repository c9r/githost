// The actor queue's alarm, on a real object's storage: what the tail of a request leaves set while a
// drain has a message claimed, and when an alarm is already due. The runtime retries a dead alarm
// only while the stored alarm is still the one it delivered, so what's stored decides whether a
// claimed message is ever run again.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { DurableObjectState } from "@cloudflare/workers-types";
import { applyAspectMigrations } from "@githost/lib/migrate";
import type * as Queue from "@githost/lib/queue";
import * as QueueOps from "@githost/lib/queue-ops";
import * as QueueSql from "@githost/lib/queue-sql";

const HOUR_MS = 3_600_000;

/** Run `fn` with the queue of an object of its own. */
async function withQueue(
  name: string,
  fn: (context: Queue.Context) => Promise<void>,
): Promise<void> {
  await runInDurableObject(
    env.RepoDomain.getByName(name),
    async (_instance, state: DurableObjectState) => {
      applyAspectMigrations(state.storage, QueueSql.migrations);
      await fn({
        storage: state.storage,
        sql: state.storage.sql,
        activeStream: undefined,
      });
      await state.storage.deleteAlarm();
    },
  );
}

function enqueue(context: Queue.Context, scheduled: number): void {
  QueueSql.enqueue(
    context.sql,
    { type: "test/work" },
    { priority: 0, scheduled },
  );
}

describe("the queue's alarm", () => {
  it("stays set for a claimed message when a request finds nothing else queued", async () => {
    await withQueue("queue-alarm-claimed", async (context) => {
      const now = Date.now();
      enqueue(context, now);
      // An earlier request set this one while the drain ran; the drain has since claimed its message.
      await context.storage.setAlarm(now + HOUR_MS);
      expect(QueueSql.claim(context.sql, now)).toBeDefined();
      await QueueOps.scheduleNextAlarm(context, now);
      expect(await context.storage.getAlarm()).toBe(
        now + QueueOps.ALARM_GRACE_MS,
      );
    });
  });

  it("comes back for a claimed message before work scheduled later", async () => {
    await withQueue("queue-alarm-later", async (context) => {
      const now = Date.now();
      enqueue(context, now);
      enqueue(context, now + HOUR_MS);
      QueueSql.claim(context.sql, now);
      await QueueOps.scheduleNextAlarm(context, now);
      expect(await context.storage.getAlarm()).toBe(
        now + QueueOps.ALARM_GRACE_MS,
      );
    });
  });

  it("is deleted once the claimed message is done", async () => {
    await withQueue("queue-alarm-done", async (context) => {
      const now = Date.now();
      enqueue(context, now);
      const claimed = QueueSql.claim(context.sql, now);
      if (claimed === undefined) throw new Error("nothing claimed");
      await QueueOps.scheduleNextAlarm(context, now);
      QueueSql.delete(context.sql, claimed);
      await QueueOps.scheduleNextAlarm(context, now);
      expect(await context.storage.getAlarm()).toBeNull();
    });
  });

  it("isn't put off by requests that come while it's due, and is set again if it never arrives", async () => {
    await withQueue("queue-alarm-due", async (context) => {
      // Ahead of the clock, so the runtime doesn't deliver it while the test looks.
      const due = Date.now() + HOUR_MS;
      enqueue(context, due);
      await QueueOps.scheduleNextAlarm(context, due);
      await QueueOps.scheduleNextAlarm(context, due + 50);
      expect(await context.storage.getAlarm()).toBe(due);
      const late = due + QueueOps.ALARM_GRACE_MS;
      await QueueOps.scheduleNextAlarm(context, late);
      expect(await context.storage.getAlarm()).toBe(late);
    });
  });
});
