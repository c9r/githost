// The rate limits as time passes (src/ratelimit/ratelimit-ops.ts), on a real Account's storage with
// the clock given: the primary window is fixed, from its first counted request to its reset, and the
// secondary limit slides. tests/api/limits.ts holds the rest end to end, where no window ends.
import { env, runInDurableObject } from "cloudflare:test";
import type { Meter } from "@githost/lib/ratelimit";
import { beforeEach, describe, expect, it } from "vitest";
import * as RateLimitMemory from "../../src/ratelimit/ratelimit-memory.ts";
import * as RateLimitOps from "../../src/ratelimit/ratelimit-ops.ts";
import * as Account from "../../src/account/account.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import { SESSION_FIXTURES } from "../fixtures/session.ts";
import { makeWorld } from "./replay.ts";

const ACCOUNT = ACCOUNTS.agent;

const T0 = 1_800_000_000_000;
const HOUR_MS = 3_600_000;

const meter = (m: Partial<Meter> = {}): Meter => ({
  resource: "core",
  cost: 1,
  write: false,
  conditional: false,
  ...m,
});

/** `fn` with the agent's Account storage, a fresh wake's memory, and a charge at `at` ms past T0. */
async function onAccount(
  fn: (
    charge: (
      at: number,
      m?: Partial<Meter>,
    ) => ReturnType<typeof RateLimitOps.charge>,
    store: RateLimitMemory.Store,
  ) => void,
): Promise<void> {
  await runInDurableObject(
    env.AccountDomain.getByName(Account.objectName({ accountId: ACCOUNT })),
    (_instance, state) => {
      const store: RateLimitMemory.Store = {
        sql: state.storage.sql,
        rate: RateLimitMemory.empty(),
      };
      fn(
        (at, m) =>
          RateLimitOps.charge(store, {
            accountId: ACCOUNT,
            meter: meter(m),
            tokenId: null,
            now: T0 + at,
          }),
        store,
      );
    },
  );
}

const capped = (
  store: RateLimitMemory.Store,
  caps: { core?: number; writesPerMinute?: number; writesPerHour?: number },
) =>
  RateLimitOps.setCaps(
    store,
    ACCOUNT,
    {
      caps: {
        core: caps.core ?? null,
        graphql: null,
        writesPerMinute: caps.writesPerMinute ?? null,
        writesPerHour: caps.writesPerHour ?? null,
      },
    },
    T0,
  );

describe("rate limits as time passes", () => {
  beforeEach(async () => {
    await makeWorld(SESSION_FIXTURES.start);
  });

  it("holds the primary limit to the window's end, then starts a new one with the next request", async () => {
    await onAccount((charge, store) => {
      capped(store, { core: 2 });
      const first = charge(0);
      expect(first.core).toEqual({
        limit: 2,
        used: 1,
        remaining: 1,
        reset: (T0 + HOUR_MS) / 1000,
      });
      // The window is fixed: a later request doesn't move its end.
      expect(charge(HOUR_MS / 2).core.reset).toBe(first.core.reset);
      const over = charge(HOUR_MS - 10_000);
      expect([over.refused, over.retryAfter, over.core.used]).toEqual([
        "primary",
        10,
        2,
      ]);
      // A conditional one is refused at nothing left too, though it may cost nothing.
      expect(
        charge(HOUR_MS - 5000, { cost: 0, conditional: true }).refused,
      ).toBe("primary");
      const next = charge(HOUR_MS + 30_000);
      expect([next.refused, next.core]).toEqual([
        null,
        {
          limit: 2,
          used: 1,
          remaining: 1,
          reset: (T0 + 2 * HOUR_MS + 30_000) / 1000,
        },
      ]);
    });
  });

  it("slides the secondary limit: a write is refused until the oldest leaves the minute, and the hour", async () => {
    await onAccount((charge, store) => {
      capped(store, { writesPerMinute: 2, writesPerHour: 3 });
      const write = (at: number) => {
        const s = charge(at, { write: true });
        return [s.refused, s.retryAfter, s.core.used];
      };
      expect(write(0)).toEqual([null, 0, 1]);
      expect(write(20_000)).toEqual([null, 0, 2]);
      // The first leaves at 60 s; a refused write charges nothing.
      expect(write(40_000)).toEqual(["secondary", 20, 2]);
      expect(charge(41_000).refused).toBeNull();
      expect(write(61_000)).toEqual([null, 0, 4]);
      // Three in the hour: the next waits for the first to leave it.
      expect(write(HOUR_MS - 30_000)).toEqual(["secondary", 30, 4]);
      expect(write(HOUR_MS + 1000)[0]).toBeNull();
    });
  });

  it("counts page views apart from the API's requests, and refuses them past their own limit", async () => {
    await onAccount((charge) => {
      const limit = RateLimitOps.LIMITS.web;
      const last = charge(0, { resource: "web", cost: limit });
      expect([last.refused, last.web.remaining, last.core.used]).toEqual([
        null,
        0,
        0,
      ]);
      expect(charge(1000, { resource: "web" }).refused).toBe("primary");
      expect(charge(1000).refused).toBeNull();
    });
  });
});
