// The actor queue (src/domain/queue-sql.ts, queue-ops.ts) on a real Durable Object's SQL: coalescing
// per (type, key), a cause during a running message queued after it, failures backing off without
// holding up others, the drain bounded by the invocation's subrequest budget, and the tail that arms
// the alarm from the queue.
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { Budget, chargeAmbient, runWith } from "../src/budget";
import * as QueueSql from "../src/domain/queue-sql";
import { arm, drain } from "../src/domain/queue-ops";
import {
  type MessageTypes,
  messageType,
  PRIORITY_FOREGROUND,
} from "../src/domain/queue";
import { inboxStub } from "../src/events/notify";
import { applyAspectMigrations } from "../src/migrate";

let n = 0;
/** A fresh object's SQL and storage, with the queue's table. */
function inQueue<R>(
  f: (sql: SqlStorage, storage: DurableObjectStorage) => Promise<R> | R,
): Promise<R> {
  return runInDurableObject(
    inboxStub(env, `queue-test-${++n}`),
    async (_o, state) => {
      applyAspectMigrations(state.storage, QueueSql.migrations);
      return f(state.storage.sql, state.storage);
    },
  );
}

interface Ping {
  readonly type: "test/ping";
  readonly repo: string;
}
const ping = (repo: string): Ping => ({ type: "test/ping", repo });
const T0 = 1_000_000;

describe("enqueue", () => {
  it("coalesces per type and key: one waits, at the sooner time and higher priority", () =>
    inQueue((sql) => {
      QueueSql.enqueue(sql, ping("a"), { key: "a", at: T0 + 5000 });
      QueueSql.enqueue(sql, ping("a"), { key: "a", at: T0 + 1000 });
      QueueSql.enqueue(sql, ping("a"), {
        key: "a",
        at: T0 + 9000,
        priority: PRIORITY_FOREGROUND,
      });
      QueueSql.enqueue(sql, ping("b"), { key: "b", at: T0 });
      expect(QueueSql.pending(sql, "test/ping", "a")).toBe(1);
      expect(QueueSql.pending(sql, "test/ping")).toBe(2);
      // a is foreground now, so it's claimed first even though b is due sooner.
      expect(QueueSql.claim(sql, T0 + 1000)?.key).toBe("a");
    }));

  it("a cause while its message runs queues one more after it, and putting the running one back merges them", () =>
    inQueue((sql) => {
      QueueSql.enqueue(sql, ping("a"), { key: "a", at: T0 });
      const m = QueueSql.claim(sql, T0);
      expect(m).toBeDefined();
      QueueSql.enqueue(sql, ping("a"), { key: "a", at: T0 + 10 });
      expect(QueueSql.pending(sql, "test/ping", "a")).toBe(1);
      // The running one fails: one message remains, at the sooner of the two times, its failure kept.
      QueueSql.release(sql, m!.id, T0 + 60_000, true);
      const rows = sql
        .exec<{ scheduled: number; attempts: number }>(
          "SELECT scheduled, attempts FROM queue",
        )
        .toArray();
      expect(rows).toEqual([{ scheduled: T0 + 10, attempts: 1 }]);
    }));
});

describe("drain", () => {
  it("runs due messages in order; one that throws backs off and the rest run", () =>
    inQueue(async (sql) => {
      const ran: string[] = [];
      const types: MessageTypes<null> = {
        "test/ping": messageType<Ping, null>({
          key: (m) => m.repo,
          cost: 1,
          receive: (_c, m) => {
            ran.push(m.repo);
            if (m.repo === "bad") throw new Error("down");
          },
        }),
      };
      for (const r of ["bad", "b", "c"])
        QueueSql.enqueue(sql, ping(r), { key: r, at: T0 });
      QueueSql.enqueue(sql, ping("later"), { key: "later", at: T0 + 5000 });
      const d = await drain(sql, null, types, () => T0);
      expect(ran).toEqual(["bad", "b", "c"]);
      expect(d).toEqual({ done: 2, failed: 1, more: false });
      const bad = sql
        .exec<{ scheduled: number; attempts: number }>(
          "SELECT scheduled, attempts FROM queue WHERE key = 'bad'",
        )
        .one();
      expect(bad).toEqual({ scheduled: T0 + 60_000, attempts: 1 });
      // Its second failure waits twice as long.
      await drain(sql, null, types, () => T0 + 60_000);
      expect(
        sql
          .exec<{ s: number }>(
            "SELECT scheduled AS s FROM queue WHERE key = 'bad'",
          )
          .one().s,
      ).toBe(T0 + 60_000 + 120_000);
    }));

  it("stops before a message its budget can't cover, leaving it due, and says there's more", () =>
    inQueue(async (sql) => {
      // Each message declares 6 and spends 6: with 16, two run and the third would pass the limit.
      const types: MessageTypes<null> = {
        "test/ping": messageType<Ping, null>({
          key: (m) => m.repo,
          cost: 6,
          receive: () => {
            for (let i = 0; i < 6; i++) chargeAmbient("test");
          },
        }),
      };
      for (const r of ["a", "b", "c"])
        QueueSql.enqueue(sql, ping(r), { key: r, at: T0 });
      const budget = new Budget(16, true);
      const d = await runWith(budget, () => drain(sql, null, types, () => T0));
      expect(d).toEqual({ done: 2, failed: 0, more: true });
      expect(budget.used).toBe(12);
      expect(QueueSql.pending(sql, "test/ping")).toBe(1);
      expect(
        sql.exec<{ a: number }>("SELECT MAX(attempts) AS a FROM queue").one().a,
      ).toBe(0);
    }));

  it("keeps a message of a type it doesn't know, and puts stale claims back", () =>
    inQueue(async (sql) => {
      QueueSql.enqueue(sql, { type: "gone/away" }, { key: "x", at: T0 });
      QueueSql.enqueue(sql, ping("a"), { key: "a", at: T0 });
      // A drain reset mid-message left this claim.
      QueueSql.claim(sql, T0);
      const d = await drain(sql, null, {}, () => T0);
      expect(d.done).toBe(0);
      expect(QueueSql.pending(sql, "gone/away")).toBe(1);
      expect(QueueSql.pending(sql, "test/ping")).toBe(1);
    }));
});

describe("arm", () => {
  it("fires now for due work, at the time of scheduled work, and deletes the alarm when there's none", () =>
    inQueue(async (sql, storage) => {
      const now = Date.now();
      await storage.setAlarm(now + 999_999);
      await arm(storage, sql, now);
      expect(await storage.getAlarm()).toBeNull();
      QueueSql.enqueue(sql, ping("a"), { key: "a", at: now + 30_000 });
      await arm(storage, sql, now);
      expect(await storage.getAlarm()).toBe(now + 30_000);
      // Another time the object needs (a retention pass) sooner than the queue's.
      await arm(storage, sql, now, now + 10_000);
      expect(await storage.getAlarm()).toBe(now + 10_000);
      QueueSql.enqueue(sql, ping("b"), { key: "b", at: now - 5 });
      await arm(storage, sql, now);
      // Due now: the runtime keeps an alarm set in the past (or now) as its own current time.
      const due = await storage.getAlarm();
      expect(due).toBeGreaterThanOrEqual(now);
      expect(due).toBeLessThanOrEqual(Date.now());
      await storage.deleteAlarm();
    }));
});
