// Waking an agent that isn't taking (src/events/wake.ts): said once, only when no one is taking.
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { RepoRef } from "../src/events/emit";
import type { Inbox } from "../src/events/inbox";
import { inboxStub } from "../src/events/notify";
import { retainBy } from "../src/retention";
import { deliverSlot, SETTLE } from "../src/events/slots";
import {
  heldUntil,
  recheckWake,
  tookNow,
  WAKE_AFTER_MS,
  wakeAuthors,
  wakeDue,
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

describe("waking an agent that isn't taking", () => {
  it("says it once, with the authors, until the agent takes again", async () => {
    const { login, run } = inbox("Scout");
    await run((sql) => {
      const T = 1_000_000;
      expect(
        wakeDue(
          sql,
          login,
          false,
          ["Ana", "ana", undefined, "bo", "cy", "di", "ed"],
          T,
          ["message", "comment", "message"],
        ),
      ).toEqual({
        agent: "scout",
        authors: ["ana", "bo", "cy", "di", "ed"],
        reasons: ["comment", "message"],
        at: T,
      });
      // Said; nothing more until a take.
      expect(
        wakeDue(sql, login, false, ["ana"], T + 1, ["comment"]),
      ).toBeUndefined();
      // A take: the session is taking, so a settle soon after wakes no one.
      // The first take after a wake says the agent is listening; a second doesn't repeat it.
      expect(tookNow(sql, login, T + 2)).toEqual({
        agent: "scout",
        took: true,
      });
      expect(tookNow(sql, login, T + 2)).toBeUndefined();
      expect(
        wakeDue(sql, login, false, ["ana"], T + 3, ["comment"]),
      ).toBeUndefined();
      // Past WAKE_AFTER_MS with no take: the session stopped taking, so say it again.
      expect(
        wakeDue(sql, login, false, [], T + 2 + WAKE_AFTER_MS, [])?.authors,
      ).toEqual([]);
    });
  });

  it("a line that settles just after a take is looked at again a minute after it, and wakes if still untaken", async () => {
    const { login, run } = inbox("Quiet");
    await run((sql) => {
      const T = 2_000_000;
      tookNow(sql, login, T);
      // The session took, then went quiet: a mention settling 10 s later isn't said yet, but held.
      expect(
        wakeDue(sql, login, false, ["Ana"], T + 10_000, ["mention"]),
      ).toBeUndefined();
      expect(
        wakeDue(sql, login, false, ["bo"], T + 20_000, ["message"]),
      ).toBeUndefined();
      expect(heldUntil(sql)).toBe(T + WAKE_AFTER_MS);
      // Too soon: look again when the take is a minute old.
      expect(recheckWake(sql, false, true, T + 30_000)).toEqual({
        next: T + WAKE_AFTER_MS,
      });
      // A minute on, still untaken, no one taking: said, with both causes.
      expect(recheckWake(sql, false, true, T + WAKE_AFTER_MS)).toEqual({
        wake: {
          agent: "quiet",
          authors: ["ana", "bo"],
          reasons: ["mention", "message"],
          at: T + WAKE_AFTER_MS,
        },
        next: undefined,
      });
      expect(heldUntil(sql)).toBeUndefined();
      expect(sent(sql)).toBe(T + WAKE_AFTER_MS);
    });
  });

  it("lets go of what was held once it's been taken, or a wake was said", async () => {
    const { login, run } = inbox();
    await run((sql) => {
      const T = 3_000_000;
      tookNow(sql, login, T);
      wakeDue(sql, login, false, ["ana"], T + 5_000, ["mention"]);
      // The next take had it: nothing ready, nothing to wake for.
      expect(recheckWake(sql, false, false, T + WAKE_AFTER_MS)).toEqual({
        next: undefined,
      });
      expect(heldUntil(sql)).toBeUndefined();
      expect(sent(sql)).toBeUndefined();
      // Held again, but a take is waiting at the re-check: look later, say nothing.
      wakeDue(sql, login, false, ["ana"], T + 6_000, ["mention"]);
      expect(recheckWake(sql, true, true, T + WAKE_AFTER_MS)).toEqual({
        next: T + 2 * WAKE_AFTER_MS,
      });
    });
  });

  it("says nothing while a take is waiting", async () => {
    const { login, run } = inbox();
    await run((sql) => {
      expect(
        wakeDue(sql, login, true, ["ana"], 1, ["comment"]),
      ).toBeUndefined();
      expect(sent(sql)).toBeUndefined();
    });
  });

  it("a slot settling in the alarm with no one taking puts one wake on the queue", async () => {
    const { login, stub, run } = inbox();
    const now = Date.now();
    await run(async (sql, storage) => {
      deliverSlot(
        sql,
        {
          login,
          repo: REPO,
          subject: {
            type: "Issue",
            number: 3,
            title: "Tabs",
            url: "/acme/web/issues/3",
          },
          reason: "assign",
          event: "e1",
          at: now,
          actor: { login: "Ana", type: "User" },
          state: { v: 1, now: { assigned: "1" }, was: { assigned: "0" } },
        },
        now - 60_000,
        SETTLE,
      );
      await retainBy(storage, "settle", now - 5_000);
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    await run((sql) => {
      expect(sent(sql)).toBeGreaterThan(0);
    });
  });

  it("the alarm's re-check wakes for a line that settled just after a take and is still untaken", async () => {
    const { login, stub, run } = inbox();
    const now = Date.now();
    await run(async (sql, storage) => {
      // A take a little over a minute ago, then a line settled while it was recent: held.
      tookNow(sql, login, now - WAKE_AFTER_MS - 1_000);
      deliverSlot(
        sql,
        {
          login,
          repo: REPO,
          subject: {
            type: "Issue",
            number: 4,
            title: "Tabs",
            url: "/acme/web/issues/4",
          },
          reason: "mention",
          event: "e2",
          at: now - WAKE_AFTER_MS,
          actor: { login: "Ana", type: "User" },
          state: { v: 1, now: { comments: "1" }, was: { comments: "0" } },
        },
        now - WAKE_AFTER_MS,
        SETTLE,
      );
      await retainBy(storage, "settle", now - 5_000);
    });
    // The alarm settles it; with the take now past a minute it says it at once.
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    await run((sql) => {
      expect(sent(sql)).toBeGreaterThan(0);
    });

    // The held path: a take just now, a line settling: held, and looked at again by the alarm.
    const other = inbox();
    await other.run(async (sql, storage) => {
      const t = Date.now();
      tookNow(sql, other.login, t - WAKE_AFTER_MS + 2_000);
      expect(
        wakeDue(sql, other.login, false, ["ana"], t, ["mention"]),
      ).toBeUndefined();
      // Something ready and untaken for the re-check to find.
      deliverSlot(
        sql,
        {
          login: other.login,
          repo: REPO,
          subject: {
            type: "Issue",
            number: 5,
            title: "Tabs",
            url: "/acme/web/issues/5",
          },
          reason: "mention",
          event: "e3",
          at: t - 60_000,
          actor: { login: "Ana", type: "User" },
          state: { v: 1, now: { comments: "1" }, was: { comments: "0" } },
        },
        t - 60_000,
        SETTLE,
      );
      await retainBy(storage, "settle", t - 5_000);
    });
    // First alarm: settles the line; the held wake waits for the take to be a minute old.
    expect(await runDurableObjectAlarm(other.stub)).toBe(true);
    await other.run(async (sql, storage) => {
      expect(heldUntil(sql)).toBeDefined();
      // Age the take, and bring the re-check due now.
      sql.exec("UPDATE wake SET took_at = ?", Date.now() - WAKE_AFTER_MS - 1);
      sql.exec(
        "UPDATE _retention SET due = ? WHERE pass = 'wake'",
        Date.now() - 1,
      );
      await storage.setAlarm(Date.now());
    });
    expect(await runDurableObjectAlarm(other.stub)).toBe(true);
    await other.run((sql) => {
      expect(sent(sql)).toBeGreaterThan(0);
      expect(heldUntil(sql)).toBeUndefined();
    });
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
