// Waking an agent that isn't taking (src/events/wake.ts): judged on what waits unacknowledged,
// said again with backoff while nothing takes, sooner for a new cause; and the runner's "asleep"
// ending a take that belonged to a session that's gone. Time is a parameter in the unit cases.
import type {
  DurableObjectStorage,
  SqlStorage,
} from "@cloudflare/workers-types";
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { RepoRef } from "../src/events/emit";
import type { Delivery, Inbox } from "../src/events/inbox";
import { inboxStub } from "../src/events/notify";
import { RETRY_FIRST_MS, retainBy } from "../src/retention";
import { patchEnv } from "./interleave";
import {
  deliverSlot,
  fireSlot,
  foldReach,
  readyLines,
  SETTLE,
  slotKey,
} from "../src/events/slots";
import {
  checkWake,
  REWAKE_MS,
  sleptNow,
  tookNow,
  WAKE_AFTER_MS,
  WAKE_TRIES,
  wakeAuthors,
} from "../src/events/wake";

const REPO: RepoRef = { id: 7, full_name: "acme/web", visibility: "private" };

let n = 0;
function inbox(login = `scout${++n}`) {
  const stub = inboxStub(env, login);
  const run = <R>(f: (sql: SqlStorage, storage: DurableObjectStorage) => R) =>
    runInDurableObject(stub, async (_o: Inbox, state) =>
      f(state.storage.sql, state.storage),
    );
  return { login, stub, run };
}

const sent = (sql: SqlStorage) =>
  sql
    .exec<{ sent_at: number | null }>("SELECT sent_at FROM wake WHERE k = 1")
    .toArray()[0]?.sent_at ?? undefined;

const issue = (number: number) => ({
  type: "Issue" as const,
  number,
  title: "Tabs",
  url: `/acme/web/issues/${number}`,
});

/** A mention of `login` on issue `number` by `by`, at version v. */
const mention = (
  login: string,
  number: number,
  by: string,
  v: number,
  at: number,
): Delivery => ({
  login,
  repo: REPO,
  subject: issue(number),
  reason: "mention",
  event: `e${number}:${v}`,
  at,
  actor: { login: by, type: "User" },
  state: { v, now: { comments: String(v) }, was: { comments: String(v - 1) } },
});

/** Settle a mention into a line that waits (fired, unacknowledged), DO-local. */
function line(
  sql: SqlStorage,
  login: string,
  number: number,
  by: string,
  t: number,
): void {
  deliverSlot(
    sql,
    { ...mention(login, number, by, 1, t), repo: REPO, reason: "mention" },
    t,
    SETTLE,
  );
  fireSlot(sql, slotKey(REPO, issue(number), undefined), t);
}

describe("waking an agent that isn't taking", () => {
  it("an Inbox never taken from (a person's) says nothing", async () => {
    const { login, run } = inbox();
    await run((sql) => {
      line(sql, login, 1, "ana", 1_000);
      expect(checkWake(sql, login, false, 10 * WAKE_AFTER_MS)).toEqual({
        next: undefined,
      });
    });
  });

  it("wakes once a line waits with no take for a minute, naming its causes; again with backoff, a bounded number of times", async () => {
    const { login, run } = inbox("Scout");
    await run((sql) => {
      const T = 1_000_000;
      tookNow(sql, login, T);
      line(sql, login, 1, "Ana", T + 5_000);
      // The take is recent: look when it's a minute old.
      expect(checkWake(sql, login, false, T + 5_000)).toEqual({
        next: T + WAKE_AFTER_MS,
      });
      // A take is open: look again later.
      expect(checkWake(sql, login, true, T + WAKE_AFTER_MS)).toEqual({
        next: T + 2 * WAKE_AFTER_MS,
      });
      let at = T + 2 * WAKE_AFTER_MS;
      expect(checkWake(sql, login, false, at)).toEqual({
        wake: { agent: "scout", authors: ["ana"], reasons: ["mention"], at },
        said: { at, before: { sent_at: null, tries: 0, said: null } },
        next: at + REWAKE_MS,
      });
      // Nothing took: said again at 1, 2, 4, … minutes, WAKE_TRIES in all.
      for (let i = 1; i < WAKE_TRIES; i++) {
        const gap = REWAKE_MS * 2 ** (i - 1);
        expect(checkWake(sql, login, false, at + gap - 1)).toEqual({
          next: at + gap,
        });
        at += gap;
        expect(checkWake(sql, login, false, at).wake?.at).toBe(at);
      }
      expect(checkWake(sql, login, false, at + 3_600_000)).toEqual({
        next: undefined,
      });
      // The agent takes: it's listening, and the count starts again.
      expect(tookNow(sql, login, at + 3_600_001)).toEqual({
        agent: "scout",
        took: true,
        at: at + 3_600_001,
      });
      expect(tookNow(sql, login, at + 3_600_002)).toBeUndefined();
    });
  });

  it("a new cause, not named by the last wake, wakes again after a minute rather than the backoff", async () => {
    const { login, run } = inbox();
    await run((sql) => {
      const T = 2_000_000;
      tookNow(sql, login, T);
      line(sql, login, 1, "ana", T + 1_000);
      const w1 = T + WAKE_AFTER_MS;
      expect(checkWake(sql, login, false, w1).wake?.authors).toEqual(["ana"]);
      const w2 = w1 + REWAKE_MS;
      expect(checkWake(sql, login, false, w2).wake?.authors).toEqual(["ana"]);
      // The next try is 2 minutes on; bo's message is new, so a minute is enough.
      line(sql, login, 2, "bo", w2 + 1_000);
      expect(checkWake(sql, login, false, w2 + 1_000)).toEqual({
        next: w2 + WAKE_AFTER_MS,
      });
      expect(checkWake(sql, login, false, w2 + WAKE_AFTER_MS).wake).toEqual({
        agent: login,
        authors: ["ana", "bo"],
        reasons: ["mention"],
        at: w2 + WAKE_AFTER_MS,
      });
    });
  });

  it("judges what waits, not what fired: a line leased to a take that never acked it, and a change folded into it, still wake", async () => {
    const { login, run } = inbox();
    await run((sql) => {
      const T = 3_000_000;
      tookNow(sql, login, T);
      line(sql, login, 1, "ana", T + 3_000);
      // Leased to the take of a session that has gone: not ready, still unacknowledged.
      sql.exec(
        "UPDATE slots SET lease = 'dead\tx', lease_until = ?",
        T + 3_000 + 120_000,
      );
      // A second mention on the same issue folds into the unread thread: nothing fires.
      deliverSlot(
        sql,
        {
          ...mention(login, 1, "ana", 2, T + 9_000),
          repo: REPO,
          reason: "mention",
        },
        T + 9_000,
        SETTLE,
      );
      expect(
        fireSlot(sql, slotKey(REPO, issue(1), undefined), T + 20_000),
      ).toBeUndefined();
      expect(
        checkWake(sql, login, false, T + WAKE_AFTER_MS).wake?.reasons,
      ).toEqual(["mention"]);
    });
  });

  it("acknowledged is heard: nothing waits, nothing wakes", async () => {
    const { login, run } = inbox();
    await run((sql) => {
      const T = 4_000_000;
      tookNow(sql, login, T);
      line(sql, login, 1, "ana", T + 1_000);
      sql.exec("UPDATE slots SET delivered = fired");
      expect(checkWake(sql, login, false, T + WAKE_AFTER_MS)).toEqual({
        next: undefined,
      });
      expect(sent(sql)).toBeUndefined();
    });
  });

  it("the session slept: its last take counts as a minute old, and a wake said before it counts for nothing", async () => {
    const { login, run } = inbox();
    await run((sql) => {
      const T = 5_000_000;
      tookNow(sql, login, T);
      line(sql, login, 1, "ana", T + 1_000);
      sleptNow(sql, T + 2_000);
      expect(checkWake(sql, login, false, T + 3_000).wake?.at).toBe(T + 3_000);
      // Said; the runner reports the session asleep again: the next wake needn't wait a backoff.
      sleptNow(sql, T + 4_000);
      expect(checkWake(sql, login, false, T + 5_000).wake?.at).toBe(T + 5_000);
    });
  });
});

describe("a comment's reach: a mention only sent never wakes (issues/reach.ts)", () => {
  /** Settle a mention of version v on issue 1, with the commenter's reach, into a line that waits. */
  const reached = (
    sql: SqlStorage,
    login: string,
    v: number,
    t: number,
    reach: "now" | "send" | undefined,
  ) => {
    deliverSlot(
      sql,
      {
        ...mention(login, 1, "ana", v, t),
        repo: REPO,
        reason: "mention",
        reach,
      },
      t,
      SETTLE,
    );
    fireSlot(sql, slotKey(REPO, issue(1), undefined), t + 10_000);
  };

  it("folds: now wins, then no choice; send only when every pending line was sent", () => {
    expect(foldReach(undefined, "send")).toBe("send");
    expect(foldReach(undefined, undefined)).toBeNull();
    expect(foldReach("send", "send")).toBe("send");
    expect(foldReach("send", "now")).toBe("now");
    expect(foldReach("now", "send")).toBe("now");
    expect(foldReach("send", undefined)).toBeNull();
    expect(foldReach(null, "send")).toBeNull();
    expect(foldReach(null, "now")).toBe("now");
  });

  it("a send waits for the agent's pause and never wakes it; a now on the same subject does; once heard, a send is a send again", async () => {
    const { login, run } = inbox();
    await run((sql) => {
      const T = 6_000_000;
      tookNow(sql, login, T);
      reached(sql, login, 1, T + 1_000, "send");
      // Offered to the agent, marked for its pause; nothing wakes it.
      expect(readyLines(sql, T + 20_000).lines.map((l) => l.reach)).toEqual([
        "send",
      ]);
      expect(checkWake(sql, login, false, T + 10 * WAKE_AFTER_MS)).toEqual({
        next: undefined,
      });
      // The commenter asks again, now: the pending change is a now, and wakes.
      reached(sql, login, 2, T + 11 * WAKE_AFTER_MS, "now");
      const at = T + 12 * WAKE_AFTER_MS;
      expect(checkWake(sql, login, false, at).wake?.authors).toEqual(["ana"]);
      expect(readyLines(sql, at).lines[0]?.reach).toBe("now");
      // Heard and opened: nothing is pending, so the next send is only a send.
      sql.exec("UPDATE slots SET delivered = fired");
      sql.exec("UPDATE threads SET unread = 0");
      tookNow(sql, login, at + 1_000);
      reached(sql, login, 3, at + 2_000, "send");
      expect(readyLines(sql, at + 20_000).lines[0]?.reach).toBe("send");
      expect(checkWake(sql, login, false, at + 10 * WAKE_AFTER_MS)).toEqual({
        next: undefined,
      });
    });
  });

  it("a now names its writers and their repository, for the consumer's one check; send and no choice don't", async () => {
    const { login, run } = inbox("Builder");
    await run((sql) => {
      const T = 8_000_000;
      tookNow(sql, login, T);
      const at = (i: number) => T + i * 1_000;
      const on = (n: number, by: string, reach: "now" | "send" | undefined) => {
        deliverSlot(
          sql,
          {
            ...mention(login, n, by, 1, at(n)),
            repo: REPO,
            reason: "mention",
            reach,
          },
          at(n),
          SETTLE,
        );
        fireSlot(sql, slotKey(REPO, issue(n), undefined), at(n) + 10_000);
      };
      on(1, "Rhea", "now");
      on(2, "bo", "send");
      on(3, "cy", undefined);
      on(4, "builder", "now");
      const wake = checkWake(sql, login, false, T + 2 * WAKE_AFTER_MS).wake;
      expect(wake?.repo).toBe("acme/web");
      // Its own comment's "now" never makes the agent its own teammate.
      expect(wake?.writers).toEqual(["rhea"]);
      expect(wake?.authors).toEqual(["rhea", "cy", "builder"]);
    });
  });

  it("no choice keeps today's behavior: the line carries no reach, and wakes", async () => {
    const { login, run } = inbox();
    await run((sql) => {
      const T = 7_000_000;
      tookNow(sql, login, T);
      reached(sql, login, 1, T + 1_000, undefined);
      expect(readyLines(sql, T + 20_000).lines[0]).not.toHaveProperty("reach");
      expect(
        checkWake(sql, login, false, T + WAKE_AFTER_MS).wake?.reasons,
      ).toEqual(["mention"]);
    });
  });
});

describe("the Inbox's wake, end to end in the DO", () => {
  it("a delivery handed to a take that never acks it wakes the agent from the alarm, once that take is a minute old", async () => {
    const { login, stub, run } = inbox();
    // Settles at once in tests (NOTIFY_SETTLE=0); never taken from yet, so nothing is said.
    await stub.deliver(mention(login, 1, "ana", 1, Date.now()));
    await run((sql) => expect(sent(sql)).toBeUndefined());
    // The plugin of a session that then dies takes it and never acknowledges.
    const d = (await stub.take(login, 0)).delivery;
    expect(d?.lines.length).toBe(1);
    // The same issue mentioned again: it folds into the unread thread.
    await stub.deliver(mention(login, 1, "bo", 2, Date.now()));
    await run(async (sql, storage) => {
      expect(sent(sql)).toBeUndefined();
      // A minute on: the take's "wake" pass is due.
      sql.exec("UPDATE wake SET took_at = ?", Date.now() - WAKE_AFTER_MS - 1);
      sql.exec(
        "UPDATE _retention SET due = ? WHERE pass = 'wake'",
        Date.now() - 1,
      );
      await storage.setAlarm(Date.now());
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    await run((sql) => expect(sent(sql)).toBeGreaterThan(0));
  });

  it("asleep: an open take answers null, leases are offered again, and a mention just after wakes at once", async () => {
    const { login, stub, run } = inbox();
    await stub.deliver(mention(login, 1, "ana", 1, Date.now()));
    const d = (await stub.take(login, 0)).delivery;
    await stub.ack(d!.id);
    // A long-poll from the session, open as it stops.
    const open = stub.take(login, 50);
    await run(() => undefined);
    await stub.asleep();
    expect((await open).delivery).toBeNull();
    await stub.deliver(mention(login, 2, "ana", 1, Date.now()));
    await run((sql) => expect(sent(sql)).toBeGreaterThan(0));
    // What a dead take held is offered to the next one at once.
    const other = inbox();
    await other.stub.deliver(mention(other.login, 3, "ana", 1, Date.now()));
    expect((await other.stub.take(other.login, 0)).delivery).not.toBeNull();
    await other.stub.asleep();
    expect((await other.stub.take(other.login, 0)).delivery?.lines.length).toBe(
      1,
    );
  });

  it("a settle in the alarm wakes an agent that has taken before and isn't taking now", async () => {
    const { login, stub, run } = inbox();
    const now = Date.now();
    await run(async (sql, storage) => {
      tookNow(sql, login, now - 2 * WAKE_AFTER_MS);
      deliverSlot(
        sql,
        {
          ...mention(login, 4, "Ana", 1, now - 60_000),
          repo: REPO,
          reason: "mention",
        },
        now - 60_000,
        SETTLE,
      );
      await retainBy(storage, "settle", now - 5_000);
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    await run((sql) => expect(sent(sql)).toBeGreaterThan(0));
  });

  it("a wake the queue refuses isn't marked said: the next pass sends it (plat-actors' do-races)", async () => {
    const { login, stub, run } = inbox();
    const now = Date.now();
    const sends: unknown[] = [];
    let fail = true;
    const queue = {
      send: (m: unknown) => {
        if (fail) return Promise.reject(new Error("queue unavailable"));
        sends.push(m);
        return Promise.resolve();
      },
    };
    await runInDurableObject(stub, async (o: Inbox, state) => {
      Reflect.set(o, "env", { ...Reflect.get(o, "env"), WakeQueue: queue });
      tookNow(state.storage.sql, login, now - 2 * WAKE_AFTER_MS);
      deliverSlot(
        state.storage.sql,
        {
          ...mention(login, 5, "Ana", 1, now - 60_000),
          repo: REPO,
          reason: "mention",
        },
        now - 60_000,
        SETTLE,
      );
      await retainBy(state.storage, "settle", now - 5_000);
    });
    await runDurableObjectAlarm(stub).catch(() => undefined);
    // Refused: unmarked, not held off by the backoff a sent wake starts.
    await run((sql) => expect(sent(sql)).toBeUndefined());
    expect(sends).toEqual([]);
    fail = false;
    await run(async (_sql, storage) => {
      await retainBy(storage, "wake", Date.now() - 1);
    });
    await runDurableObjectAlarm(stub);
    expect(sends).toMatchObject([{ agent: login.toLowerCase() }]);
    await run((sql) => expect(sent(sql)).toBeGreaterThan(0));
  });

  it("a hook's notice wakes as its pusher would; another agent's maker isn't looked through", () => {
    const hook = { login: "register.ts[hook]", owner: "builder-1" };
    expect(
      wakeAuthors({
        actor: hook,
        change: { by: ["register.ts[hook]", "ana"] },
      }),
    ).toEqual(["builder-1", "builder-1", "ana"]);
    expect(
      wakeAuthors({
        actor: { login: "scout-2", owner: "ana" },
        change: { by: ["scout-2"] },
      }),
    ).toEqual(["scout-2", "scout-2"]);
    expect(wakeAuthors({ actor: undefined, change: { by: [] } })).toEqual([
      undefined,
    ]);
  });
});

describe("a wake whose send fails on a request path", () => {
  it("leaves the wake pass due and the alarm armed, so it is said again", async () => {
    const { login, stub, run } = inbox();
    await stub.deliver(mention(login, 1, "ana", 1, Date.now()));
    // A take that never acknowledges: the session stops holding a line.
    expect((await stub.take(login, 0)).delivery).not.toBeNull();
    const t = Date.now();
    await runInDurableObject(stub, async (inst: Inbox, state) => {
      state.storage.sql.exec("DELETE FROM _retention WHERE pass = 'wake'");
      await state.storage.deleteAlarm();
      patchEnv(inst, {
        WakeQueue: {
          send: () => Promise.reject(new Error("queue unavailable")),
        },
      });
      await expect(inst.asleep()).rejects.toThrow("queue unavailable");
    });
    await run(async (sql, storage) => {
      expect(sent(sql)).toBeUndefined();
      const due = sql
        .exec<{ due: number }>("SELECT due FROM _retention WHERE pass = 'wake'")
        .toArray()[0]?.due;
      expect(due).toBeDefined();
      expect(due).toBeLessThanOrEqual(t + RETRY_FIRST_MS + 5_000);
      const alarm = await storage.getAlarm();
      expect(alarm).not.toBeNull();
      expect(alarm).toBeLessThanOrEqual(due ?? 0);
    });
  });
});
