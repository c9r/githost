// retain() (src/retention.ts): each pass stands alone, a failing one backs off, and a request for
// a pass that arrives while it runs is kept (program issues/do-retain-lost-wakeup.md).
import type { DurableObjectStorage } from "@cloudflare/workers-types";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Inbox } from "../src/events/inbox";
import { inboxStub } from "../src/events/notify";
import {
  retain,
  retainBy,
  retryAfter,
  RETRY_FIRST_MS,
  RETRY_MAX_MS,
} from "../src/retention";

let n = 0;
/** A fresh object whose storage has _retention (an Inbox's). */
const inObject = <R>(f: (storage: DurableObjectStorage) => Promise<R>) =>
  runInDurableObject(inboxStub(env, `retain-${++n}`), (_i: Inbox, state) =>
    f(state.storage),
  );
const row = (storage: DurableObjectStorage, pass: string) =>
  storage.sql
    .exec<{ due: number }>("SELECT due FROM _retention WHERE pass = ?", pass)
    .toArray()[0];

describe("retain", () => {
  it("keeps a request for the pass that arrives while it runs, though the pass found nothing", async () => {
    await inObject(async (storage) => {
      const t = Date.now();
      await retain(storage, "p", t, async () => {
        // Across the pass's await, a request writes work due in a second.
        await Promise.resolve();
        await retainBy(storage, "p", t + 1000);
        return undefined;
      });
      expect(row(storage, "p")?.due).toBe(t + 1000);
    });
  });

  it("keeps it when the row was already due (the request's time is later than the row's)", async () => {
    await inObject(async (storage) => {
      const t = Date.now();
      await retainBy(storage, "p", t - 5000);
      await retain(storage, "p", t, async () => {
        await retainBy(storage, "p", t + 7 * 86_400_000);
        return undefined;
      });
      expect(row(storage, "p")?.due).toBe(t + 7 * 86_400_000);
    });
  });

  it("the sooner of the pass's answer and the request", async () => {
    await inObject(async (storage) => {
      const t = Date.now();
      await retain(storage, "p", t, async () => {
        await retainBy(storage, "p", t + 9000);
        return t + 3000;
      });
      expect(row(storage, "p")?.due).toBe(t + 3000);
    });
  });

  it("a failing pass backs off, doubling from a minute to an hour, and its first success resets it", async () => {
    await inObject(async (storage) => {
      let t = Date.now();
      const fail = () => Promise.reject(new Error("engine 503"));
      const waits: number[] = [];
      for (let i = 0; i < 9; i++) {
        await retain(storage, "p", t, fail);
        const r = row(storage, "p");
        if (r === undefined) throw new Error("no row");
        waits.push(r.due - t);
        t = r.due;
      }
      expect(waits).toEqual(
        [1, 2, 4, 8, 16, 32, 60, 60, 60].map((m) => m * 60_000),
      );
      expect(retryAfter(1)).toBe(RETRY_FIRST_MS);
      expect(retryAfter(50)).toBe(RETRY_MAX_MS);
      // Not due yet: nothing runs, the row stays.
      let ran = false;
      await retain(storage, "p", t - 1, () => ((ran = true), undefined));
      expect(ran).toBe(false);
      // A request while it's failing keeps the count: the next failure still waits the hour.
      await retainBy(storage, "p", t - 10);
      t -= 10;
      await retain(storage, "p", t, fail);
      expect(row(storage, "p")?.due).toBe(t + RETRY_MAX_MS);
      t += RETRY_MAX_MS;
      // Its first success resets it: the next failure waits a minute again.
      await retain(storage, "p", t, () => t + 5);
      expect(row(storage, "p")).toEqual({ due: t + 5 });
      t += 5;
      await retain(storage, "p", t, fail);
      expect(row(storage, "p")?.due).toBe(t + RETRY_FIRST_MS);
    });
  });

  it("a subrequest budget overrun propagates, by name (it may have crossed RPC)", async () => {
    await inObject(async (storage) => {
      const crossed = Object.assign(new Error("13 subrequests"), {
        name: "SubrequestBudgetExceeded",
      });
      await expect(
        retain(storage, "p", Date.now(), () => Promise.reject(crossed)),
      ).rejects.toThrow("13 subrequests");
    });
  });
});

describe("retryAfter", () => {
  it("takes a message type's own bounds", () => {
    const b = { baseMs: 2000, capMs: 300_000 };
    expect([1, 2, 3, 8, 9, 20].map((f) => retryAfter(f, b))).toEqual([
      2000, 4000, 8000, 256_000, 300_000, 300_000,
    ]);
  });
});
