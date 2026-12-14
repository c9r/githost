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
        authors: ["ana", "bo", "cy", "di"],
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
