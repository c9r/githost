// A Domain's actor queue (src/queue) on a real Durable Object's SQL. The queue is append, claim and
// ack, and these tests don't read it either: they see it through what its receivers did, what the
// drain says, and the alarm. Order; a receiver that throws holding everything behind it through its
// attempts, then dropped and logged; a claim left by a dead invocation bounded the same way; the
// must-not-be-lost pattern; the drain bounded by the invocation's subrequest budget; and the alarm.
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { Budget, chargeAmbient, runWith } from "../src/budget";
import { inboxStub } from "../src/events/notify";
import { applyAspectMigrations } from "../src/migrate";
import type * as Queue from "../src/queue/queue";
import { PRIORITY_BACKGROUND, PRIORITY_FOREGROUND } from "../src/queue/queue";
import * as QueueOps from "../src/queue/queue-ops";
import * as QueueSql from "../src/queue/queue-sql";

interface TestPing {
  readonly type: "test/ping";
  readonly repo: string;
}
interface TestPage {
  readonly type: "test/page";
  readonly n: number;
}
type TestMessage = TestPing | TestPage;

const PING = {
  kind: "may-be-dropped",
  why: "a pointer: the next ping for its repo catches up from the cursor",
  cost: 1,
} as const satisfies Queue.TypePolicy;
const PAGE = {
  kind: "must-not-be-lost",
  why: "a saga's step: its receiver records failures on its job row and continues",
  cost: 1,
} as const satisfies Queue.TypePolicy;
const policies: Queue.Policies<TestMessage> = {
  "test/ping": PING,
  "test/page": PAGE,
};

// A Domain that leaves a type out of its policies doesn't compile: a map without "test/page" isn't
// Policies (this line compiles only while that's so).
type PartialIsPolicies =
  {
    readonly "test/ping": Queue.TypePolicy;
  } extends Queue.Policies<TestMessage>
    ? true
    : false;
export const partialIsPolicies: PartialIsPolicies = false;

interface TestContext extends Queue.Context {
  readonly ran: string[];
}

let n = 0;
/** A fresh object's Context with the queue's table, and `f` run inside it. */
function inQueue<R>(f: (context: TestContext) => Promise<R> | R): Promise<R> {
  return runInDurableObject(
    inboxStub(env, "queue-test-" + String(++n)),
    async (_o, state) => {
      applyAspectMigrations(state.storage, QueueSql.migrations);
      return f({
        storage: state.storage,
        sql: state.storage.sql,
        activeStream: undefined,
        ran: [],
      });
    },
  );
}

const T0 = 1_000_000;
const ping = (repo: string): TestPing => ({ type: "test/ping", repo });
const background = (scheduled = T0): Queue.EnqueueParams => ({
  priority: PRIORITY_BACKGROUND,
  scheduled,
});

/** A receiver that records each message, and throws for repo "bad" while `failing` holds. */
function receiver(o: { failing: boolean }) {
  return (
    access: Queue.ReceiveAccess<TestContext>,
    m: TestMessage,
  ): Promise<void> => {
    const what = m.type === "test/ping" ? m.repo : "page " + String(m.n);
    access.context.ran.push(what);
    expect(access.context.activeStream).toBeInstanceOf(AbortController);
    if (o.failing && what === "bad") throw new Error("broken invariant");
    return Promise.resolve();
  };
}

/** A drain of the test Domain at `now`. */
const drainAt = (
  c: TestContext,
  now: number,
  receive: QueueOps.DrainParams<TestContext, TestMessage>["receive"],
) => QueueOps.drain(c, { entity: "test", policies, now: () => now, receive });

/** Silence the drain's log lines for a test, and hand back what it said loudly. */
function logs() {
  const loud = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const quiet = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  return {
    loud: () => loud.mock.calls.map((a) => String(a[0])),
    restore: () => {
      loud.mockRestore();
      quiet.mockRestore();
    },
  };
}

describe("drain", () => {
  it("runs due messages in order (priority, then due time, then enqueue order); a receiver may queue its successor", () =>
    inQueue(async (c) => {
      QueueSql.enqueue(c.sql, ping("x"), background());
      QueueSql.enqueue(c.sql, { type: "test/page", n: 1 }, background());
      QueueSql.enqueue(c.sql, ping("later"), background(T0 + 5000));
      QueueSql.enqueue(c.sql, ping("urgent"), {
        priority: PRIORITY_FOREGROUND,
        scheduled: T0,
      });
      const d = await drainAt(c, T0, async (access, m) => {
        await receiver({ failing: false })(access, m);
        if (m.type === "test/page" && m.n < 3)
          QueueSql.enqueue(
            c.sql,
            { type: "test/page", n: m.n + 1 },
            background(),
          );
      });
      expect(c.ran).toEqual(["urgent", "x", "page 1", "page 2", "page 3"]);
      expect(d).toEqual({ done: 5, dropped: 0, more: false });
      expect(c.activeStream).toBeUndefined();
      await drainAt(c, T0 + 5000, receiver({ failing: false }));
      expect(c.ran.at(-1)).toBe("later");
    }));

  it("a receiver that throws holds everything behind it through its attempts, then is dropped and logged, and the rest run", () =>
    inQueue(async (c) => {
      const log = logs();
      for (const r of ["bad", "b", "c"])
        QueueSql.enqueue(c.sql, ping(r), background());
      let t = T0;
      // Attempts 1–5: each holds the head, its wait doubling from 2 s; nothing behind it runs.
      for (let attempt = 1; attempt < 6; attempt++) {
        expect(await drainAt(c, t, receiver({ failing: true }))).toEqual({
          done: 0,
          dropped: 0,
          more: false,
        });
        const hold = 2_000 * 2 ** (attempt - 1);
        expect(
          await drainAt(c, t + hold - 1, receiver({ failing: true })),
        ).toEqual({
          done: 0,
          dropped: 0,
          more: false,
        });
        t += hold;
      }
      expect(c.ran).toEqual(["bad", "bad", "bad", "bad", "bad"]);
      // The sixth attempt is its last: dropped, logged loudly, and the rest run.
      expect(await drainAt(c, t, receiver({ failing: true }))).toEqual({
        done: 2,
        dropped: 1,
        more: false,
      });
      expect(c.ran).toEqual([
        "bad",
        "bad",
        "bad",
        "bad",
        "bad",
        "bad",
        "b",
        "c",
      ]);
      expect(log.loud()).toEqual([
        "DROPPED may-be-dropped queue test: test/ping #1 (attempt 6): broken invariant",
      ]);
      log.restore();
    }));

  it("a must-not-be-lost message that throws to its bound is logged as the bug it is", () =>
    inQueue(async (c) => {
      const log = logs();
      QueueSql.enqueue(c.sql, { type: "test/page", n: 1 }, background());
      const receive = (): Promise<void> =>
        Promise.reject(new Error("a throw it should have recorded"));
      let t = T0;
      for (let attempt = 1; attempt <= 6; attempt++) {
        await drainAt(c, t, receive);
        t += 2_000 * 2 ** (attempt - 1);
      }
      expect(log.loud()).toEqual([
        "DROPPED must-not-be-lost queue test: test/page #1 (attempt 6): a throw it should have recorded",
      ]);
      log.restore();
    }));

  it("a message whose invocation dies mid-message (a stale claim) is bounded the same way", () =>
    inQueue(async (c) => {
      const log = logs();
      QueueSql.enqueue(c.sql, ping("crash"), background());
      QueueSql.enqueue(c.sql, ping("next"), background());
      let t = T0;
      for (let attempt = 1; attempt <= 6; attempt++) {
        // An invocation claims it and dies (CPU, memory) before it ends.
        expect(QueueSql.claim<TestMessage>(c.sql, t)?.attempts).toBe(attempt);
        // The next drain finds the stale claim: held while attempts remain, then dropped.
        const d = await drainAt(c, t, receiver({ failing: false }));
        expect(d).toEqual(
          attempt < 6
            ? { done: 0, dropped: 0, more: false }
            : { done: 1, dropped: 1, more: false },
        );
        t += 2_000 * 2 ** (attempt - 1);
      }
      expect(c.ran).toEqual(["next"]);
      expect(log.loud()).toEqual([
        "DROPPED may-be-dropped queue test: test/ping #1 (attempt 6): its invocation ended mid-message",
      ]);
      log.restore();
    }));

  it("a must-not-be-lost receiver records an expected failure and queues its successor: nothing reaches the queue as a throw", () =>
    inQueue(async (c) => {
      // The pattern each must-not-be-lost type follows: here the engine is down for page 2.
      const failures: number[] = [];
      let engineUp = false;
      const receive = (
        _a: Queue.ReceiveAccess<TestContext>,
        m: TestMessage,
      ): Promise<void> => {
        if (m.type !== "test/page") {
          c.ran.push(m.repo);
          return Promise.resolve();
        }
        c.ran.push("page " + String(m.n));
        if (m.n === 2 && !engineUp) {
          failures.push(m.n);
          QueueSql.enqueue(c.sql, m, background(T0 + 30_000));
          return Promise.resolve();
        }
        if (m.n < 3)
          QueueSql.enqueue(
            c.sql,
            { type: "test/page", n: m.n + 1 },
            background(),
          );
        return Promise.resolve();
      };
      QueueSql.enqueue(c.sql, { type: "test/page", n: 1 }, background());
      QueueSql.enqueue(c.sql, ping("other"), background());
      expect(await drainAt(c, T0, receive)).toEqual({
        done: 3,
        dropped: 0,
        more: false,
      });
      // The engine's failure held up nothing behind it.
      expect(c.ran).toEqual(["page 1", "other", "page 2"]);
      expect(failures).toEqual([2]);
      engineUp = true;
      await drainAt(c, T0 + 30_000, receive);
      expect(c.ran).toEqual(["page 1", "other", "page 2", "page 2", "page 3"]);
    }));

  it("a may-be-dropped handler clears its wake mark before it can fail: after a drop, the next cause enqueues once and the work runs", () =>
    inQueue(async (c) => {
      const log = logs();
      // The mark, as an aspect's row would hold it ("wake due at"); a cause enqueues only on
      // unset → set, in one synchronous step with the change that causes the work.
      let wakeAt: number | undefined;
      const cause = (at: number): void => {
        if (wakeAt !== undefined) return;
        wakeAt = at;
        QueueSql.enqueue(c.sql, ping("work"), background(at));
      };
      let broken = true;
      let runs = 0;
      const receive = async (
        _a: Queue.ReceiveAccess<TestContext>,
        m: TestMessage,
      ): Promise<void> => {
        // First transaction, before any await that can fail.
        wakeAt = undefined;
        await Promise.resolve();
        runs++;
        if (broken) throw new Error("engine down: " + m.type);
      };
      cause(T0);
      cause(T0); // the mark is set: no second message
      let t = T0;
      for (let attempt = 1; attempt <= 6; attempt++) {
        await drainAt(c, t, receive);
        t += 2_000 * 2 ** (attempt - 1);
      }
      expect(runs).toBe(6);
      expect(log.loud()).toEqual([
        "DROPPED may-be-dropped queue test: test/ping #1 (attempt 6): engine down: test/ping",
      ]);
      // Dropped with its mark clear: the next cause re-arms it, once, and the work completes.
      broken = false;
      cause(t);
      cause(t);
      expect(await drainAt(c, t, receive)).toEqual({
        done: 1,
        dropped: 0,
        more: false,
      });
      expect(runs).toBe(7);
      log.restore();
    }));

  it("a foreground message overtakes a held background head, as priority orders the head", () =>
    inQueue(async (c) => {
      const log = logs();
      QueueSql.enqueue(c.sql, ping("bad"), background());
      await drainAt(c, T0, receiver({ failing: true }));
      QueueSql.enqueue(c.sql, ping("urgent"), {
        priority: PRIORITY_FOREGROUND,
        scheduled: T0,
      });
      await drainAt(c, T0 + 1, receiver({ failing: true }));
      expect(c.ran).toEqual(["bad", "urgent"]);
      log.restore();
    }));

  it("a type with no policy (a deploy-rule violation) is bounded like a throw, then dropped as unknown-type", () =>
    inQueue(async (c) => {
      const log = logs();
      QueueSql.enqueue(c.sql, { type: "gone/away" }, background());
      QueueSql.enqueue(c.sql, ping("behind"), background());
      let t = T0;
      for (let attempt = 1; attempt < 6; attempt++) {
        expect(await drainAt(c, t, receiver({ failing: false }))).toEqual({
          done: 0,
          dropped: 0,
          more: false,
        });
        t += 2_000 * 2 ** (attempt - 1);
      }
      expect(c.ran).toEqual([]);
      expect(await drainAt(c, t, receiver({ failing: false }))).toEqual({
        done: 1,
        dropped: 1,
        more: false,
      });
      expect(c.ran).toEqual(["behind"]);
      expect(log.loud()).toEqual([
        "DROPPED unknown-type queue test: gone/away #1 (attempt 6): No policy for queue message type gone/away",
      ]);
      log.restore();
    }));

  it("stops before a message its budget can't cover, its attempt taken back, and says there's more", () =>
    inQueue(async (c) => {
      const costly: Queue.Policies<TestMessage> = {
        "test/ping": { ...PING, cost: 6 },
        "test/page": { ...PAGE, cost: 6 },
      };
      for (const r of ["a", "b", "c"])
        QueueSql.enqueue(c.sql, ping(r), background());
      const budget = new Budget(16, true);
      const d = await runWith(budget, () =>
        QueueOps.drain(c, {
          entity: "test",
          policies: costly,
          now: () => T0,
          receive: (access, m) => {
            for (let i = 0; i < 6; i++) chargeAmbient("test");
            return receiver({ failing: false })(access, m);
          },
        }),
      );
      expect(d).toEqual({ done: 2, dropped: 0, more: true });
      expect(budget.used).toBe(12);
      // The next invocation runs it, on its first attempt.
      const next = QueueSql.claim<TestMessage>(c.sql, T0);
      expect(next?.payload).toEqual(ping("c"));
      expect(next?.attempts).toBe(1);
    }));
});

describe("scheduleNextAlarm", () => {
  it("fires now for due work, at a held head's end, at the time of scheduled work, and deletes the alarm when there's none", () =>
    inQueue(async (c) => {
      const log = logs();
      const now = Date.now();
      await c.storage.setAlarm(now + 999_999);
      await QueueOps.scheduleNextAlarm(c, now);
      expect(await c.storage.getAlarm()).toBeNull();
      QueueSql.enqueue(c.sql, ping("a"), background(now + 30_000));
      await QueueOps.scheduleNextAlarm(c, now);
      expect(await c.storage.getAlarm()).toBe(now + 30_000);
      // Another time the object needs (a retention pass) sooner than the queue's.
      await QueueOps.scheduleNextAlarm(c, now, now + 10_000);
      expect(await c.storage.getAlarm()).toBe(now + 10_000);
      // A head that threw is held 2 s: the alarm is for then, not now.
      QueueSql.enqueue(c.sql, ping("bad"), background(now - 5));
      await drainAt(c, now, receiver({ failing: true }));
      await QueueOps.scheduleNextAlarm(c, now);
      expect(await c.storage.getAlarm()).toBe(now + 2_000);
      await c.storage.deleteAlarm();
      log.restore();
    }));

  it("an object without the queue's table (a lazy Domain read before any write) has nothing queued", () =>
    runInDurableObject(
      inboxStub(env, "queue-test-" + String(++n)),
      async (_o, state) => {
        const c: Queue.Context = {
          storage: state.storage,
          sql: state.storage.sql,
          activeStream: undefined,
        };
        await QueueOps.scheduleNextAlarm(c, Date.now());
        expect(await state.storage.getAlarm()).toBeNull();
        expect(QueueSql.hasTable(state.storage.sql)).toBe(false);
      },
    ));
});
