// The dev clock's alarms (src/devclock.ts devAlarms): a Durable Object sets and reads alarm times
// on the shifted clock, and workerd, which fires by the real one, gets real times, never more
// than a poll ahead. Without it an alarm set from a shifted Date.now days in the past fired at
// once and set itself again, in a loop through every seed, and one set on a clock years ahead
// never fired (projects/platform/issues/push-unpack-enoent.md).

import type { DurableObjectStorage } from "@cloudflare/workers-types";
import { env } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { DEV_ALARM_POLL_MS, devAlarms, devClock } from "../src/devclock";

const DAY = 86_400_000;
const MIN = 60_000;

/** A Durable Object's storage that keeps the real alarm time it is given, as workerd's does, and a handler that counts its runs. */
function fakeObject() {
  let real: number | null = null;
  let runs = 0;
  const fake = {
    setAlarm: (t: number | Date) => {
      real = typeof t === "number" ? t : t.getTime();
      return Promise.resolve();
    },
    getAlarm: () => Promise.resolve(real),
    deleteAlarm: () => {
      real = null;
      return Promise.resolve();
    },
  } satisfies Partial<DurableObjectStorage>;
  // The three methods devAlarms wraps are all this fake needs to be.
  const storage = fake as DurableObjectStorage;
  const obj: { alarm?: () => Promise<void> } = {
    alarm: () => {
      runs++;
      return Promise.resolve();
    },
  };
  return {
    storage,
    obj,
    real: () => real,
    runs: () => runs,
    // workerd clears the alarm, then calls the handler.
    fire: async () => {
      real = null;
      await obj.alarm?.();
    },
  };
}

const on = { ...env, DEV_CLOCK: "1" };

function setClock(at: number | null): Promise<Response> {
  return devClock(
    new Request("http://x/api/dev/clock", {
      method: "PUT",
      body: JSON.stringify({
        at: at === null ? null : new Date(at).toISOString(),
      }),
    }),
    on,
    true,
  );
}

describe("dev clock alarms", () => {
  afterEach(async () => {
    await setClock(null);
  });

  it("an alarm a minute ahead on a clock three days back: polled, not run early, run once due", async () => {
    const o = fakeObject();
    devAlarms(o.storage, o.obj, on);
    const realStart = Date.now();
    await setClock(realStart - 3 * DAY);
    const want = Date.now() + MIN;
    await o.storage.setAlarm(want);
    expect(o.real()).toBeLessThanOrEqual(realStart + DEV_ALARM_POLL_MS + 1_000);
    expect(await o.storage.getAlarm()).toBe(want);
    await o.fire();
    expect(o.runs(), "fired before it is due on the shifted clock").toBe(0);
    expect(o.real(), "set again").not.toBeNull();
    await setClock(want + 1);
    await o.fire();
    expect(o.runs(), "due").toBe(1);
  });

  it("an alarm set with the clock 20 minutes back runs once the clock is put back to real time", async () => {
    const o = fakeObject();
    devAlarms(o.storage, o.obj, on);
    await setClock(Date.now() - 20 * MIN);
    await o.storage.setAlarm(Date.now() + 15 * MIN);
    await setClock(null);
    await o.fire();
    expect(o.runs()).toBe(1);
  });

  it("an alarm set on a clock years ahead fires now, not years from now", async () => {
    const o = fakeObject();
    devAlarms(o.storage, o.obj, on);
    const realStart = Date.now();
    await setClock(Date.UTC(2031, 2, 10, 12));
    await o.storage.setAlarm(Date.now());
    expect(o.real()).toBeLessThanOrEqual(realStart + 1_000);
    await o.fire();
    expect(o.runs()).toBe(1);
  });

  it("is off without DEV_CLOCK: storage and handler are untouched", async () => {
    const o = fakeObject();
    const handler = o.obj.alarm;
    devAlarms(o.storage, o.obj, { ...env, DEV_CLOCK: undefined });
    expect(o.obj.alarm).toBe(handler);
    await setClock(Date.now() - 3 * DAY);
    const t = Date.now() + MIN;
    await o.storage.setAlarm(t);
    expect(o.real()).toBe(t);
  });
});
