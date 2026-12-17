// What the actor queue costs in rows, on a real object's storage: a message from enqueue to ack, a
// trigger while one like it waits, a request that queues nothing, and the alarm with nothing due.
// Rows as Cloudflare bills them (MECHANISMS.md, "Units"): each statement's cursor rowsRead and
// rowsWritten, summed after it's consumed, and each setAlarm or deleteAlarm one row written. The
// ceilings are §0's: a message ≤ 3 R and ≤ 4 W, arming the next alarm ≤ 1 W and only when it moves,
// a request's overhead 0 W.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type {
  DurableObjectState,
  DurableObjectStorage,
  SqlStorageCursor,
  SqlStorageValue,
} from "@cloudflare/workers-types";
import { applyAspectMigrations } from "@githost/lib/migrate";
import * as Queue from "@githost/lib/queue";
import * as QueueOps from "@githost/lib/queue-ops";
import * as QueueSql from "@githost/lib/queue-sql";

type Message = { readonly type: "test/work"; readonly n: number };

const POLICIES: Queue.Policies<Message> = {
  "test/work": { kind: "may-be-dropped", why: "a test's", cost: 0 },
};

/** Rows read and written, and alarm calls, since the meter was last read. */
interface Rows {
  readonly read: number;
  readonly written: number;
}

/** A context whose storage counts what it's charged. */
interface Metered {
  readonly context: Queue.Context;
  /** The rows since the last call, and the meter reset. */
  readonly take: () => Rows;
}

function meter(storage: DurableObjectStorage): Metered {
  const cursors: { readonly rowsRead: number; readonly rowsWritten: number }[] =
    [];
  let alarmWrites = 0;
  const metered = new Proxy(storage.sql, {
    get(target, key) {
      if (key !== "exec") return Reflect.get(target, key) as unknown;
      const exec = <T extends Record<string, SqlStorageValue>>(
        query: string,
        ...bindings: unknown[]
      ): SqlStorageCursor<T> => {
        const cursor = target.exec<T>(query, ...bindings);
        cursors.push(cursor);
        return cursor;
      };
      return exec;
    },
  });
  const meteredStorage = new Proxy(storage, {
    get(target, key) {
      if (key === "sql") return metered;
      if (key === "setAlarm" || key === "deleteAlarm")
        return async (...args: unknown[]) => {
          alarmWrites++;
          return (target[key] as (...a: unknown[]) => Promise<void>).apply(
            target,
            args,
          );
        };
      const value = Reflect.get(target, key) as unknown;
      return typeof value === "function"
        ? (value as () => unknown).bind(target)
        : value;
    },
  });
  return {
    context: { storage: meteredStorage, sql: metered, activeStream: undefined },
    take: () => {
      let read = 0;
      let written = alarmWrites;
      for (const c of cursors) {
        read += c.rowsRead;
        written += c.rowsWritten;
      }
      cursors.length = 0;
      alarmWrites = 0;
      return { read, written };
    },
  };
}

async function withMeter(
  name: string,
  fn: (m: Metered) => Promise<void>,
): Promise<void> {
  await runInDurableObject(
    env.RepoDomain.getByName(name),
    async (_instance, state: DurableObjectState) => {
      applyAspectMigrations(state.storage, QueueSql.migrations);
      await fn(meter(state.storage));
      await state.storage.deleteAlarm();
    },
  );
}

const enqueue = (m: Metered, n: number, scheduled: number): void => {
  QueueSql.enqueue<Message>(
    m.context.sql,
    { type: "test/work", n },
    {
      priority: Queue.PRIORITY_BACKGROUND,
      scheduled,
    },
  );
};

const drain = (m: Metered, now: number): Promise<QueueOps.Drained> =>
  QueueOps.drain<Queue.Context, Message>(m.context, {
    entity: "test",
    receive: async () => {
      await Promise.resolve();
    },
    policies: POLICIES,
    now: () => now,
    budgetLeft: () => 1_000,
    retryAfter: () => 1_000,
  });

/** The rows each use costs here, written beside the test (`console.log`) for the notebook. */
const measured: Record<string, Rows> = {};

describe("the queue's rows", () => {
  it("a message from enqueue to ack, a trigger while it waits, and a request that queues nothing", async () => {
    await withMeter("queue-rows-message", async (m) => {
      const now = Date.now();
      // The wake's own reads (the alarm as stored, the queue's next and its held lanes) aren't a
      // message's: once a wake.
      await QueueOps.scheduleNextAlarm(m.context, now);
      measured["a wake's first tail"] = m.take();

      // A request that queues nothing: its tail.
      await QueueOps.scheduleNextAlarm(m.context, now);
      measured["request, nothing queued"] = m.take();

      // A request that queues one message, then its tail.
      enqueue(m, 1, now);
      await QueueOps.scheduleNextAlarm(m.context, now);
      const enqueued = m.take();
      measured["request queuing a message"] = enqueued;

      // The same work asked for again while it waits.
      enqueue(m, 1, now);
      await QueueOps.scheduleNextAlarm(m.context, now);
      measured["trigger while one like it waits"] = m.take();

      // The alarm: its drain runs it, and its tail arms the next (none).
      const drained = await drain(m, now);
      expect(drained.done).toBeGreaterThanOrEqual(1);
      await QueueOps.scheduleNextAlarm(m.context, now);
      const acked = m.take();
      measured["alarm running it, to ack and arming"] = acked;
      measured["one message, enqueue to ack"] = {
        read: enqueued.read + acked.read,
        written: enqueued.written + acked.written,
      };
    });
  });

  it("an alarm with work scheduled later", async () => {
    await withMeter("queue-rows-later", async (m) => {
      const now = Date.now();
      await QueueOps.scheduleNextAlarm(m.context, now);
      enqueue(m, 1, now + 3_600_000);
      await QueueOps.scheduleNextAlarm(m.context, now);
      m.take();
      await drain(m, now);
      await QueueOps.scheduleNextAlarm(m.context, now);
      measured["alarm with nothing due"] = m.take();
    });
  });

  it("twenty messages in one alarm, and a request while they wait", async () => {
    await withMeter("queue-rows-twenty", async (m) => {
      const now = Date.now();
      await QueueOps.scheduleNextAlarm(m.context, now);
      m.take();
      for (let n = 0; n < 20; n++) enqueue(m, n, now);
      await QueueOps.scheduleNextAlarm(m.context, now);
      const enqueued = m.take();
      await QueueOps.scheduleNextAlarm(m.context, now);
      measured["request, twenty waiting"] = m.take();
      expect((await drain(m, now)).done).toBe(20);
      await QueueOps.scheduleNextAlarm(m.context, now);
      const acked = m.take();
      measured["per message of twenty, enqueue to ack"] = {
        read: (enqueued.read + acked.read) / 20,
        written: (enqueued.written + acked.written) / 20,
      };
      console.log(JSON.stringify(measured, null, 1));
      // §0's ceilings, measured 2026-12-17 (program projects/platform/notebooks/floor-queue.md):
      // a message ≤ 3 R and ≤ 4 W, setAlarm included; a request's overhead and a joined trigger 0 W.
      const message = measured["one message, enqueue to ack"];
      expect(message?.read).toBeLessThanOrEqual(3);
      expect(message?.written).toBeLessThanOrEqual(4);
      expect(
        measured["per message of twenty, enqueue to ack"].read,
      ).toBeLessThanOrEqual(3);
      expect(
        measured["per message of twenty, enqueue to ack"].written,
      ).toBeLessThanOrEqual(4);
      expect(measured["request, nothing queued"]).toEqual({
        read: 0,
        written: 0,
      });
      expect(measured["request, twenty waiting"]).toEqual({
        read: 0,
        written: 0,
      });
      expect(measured["trigger while one like it waits"]?.written).toBe(0);
      expect(measured["alarm with nothing due"]?.read).toBeLessThanOrEqual(3);
      expect(measured["alarm with nothing due"]?.written).toBeLessThanOrEqual(
        1,
      );
    });
  });
});
