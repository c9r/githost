// A mergeability check whose engine call fails (pulls/consumer.ts check): on the collab queue's
// last delivery it's noted as "error", so the pull request never says "Checking" for good; on any
// earlier delivery it throws, so the queue retries it, and notes nothing. Past the engine's caps
// (its 422) the answer is final, so it's noted at once.
import { describe, expect, it } from "vitest";
import { check, LAST_ATTEMPT, lastDelivery } from "../src/pulls/consumer";
import type { Check } from "../src/repo";
import { fakeMessage } from "./batch";

const HEAD = "a".repeat(40);
const TIP = "b".repeat(40);
const job = { key: "k", packs: [], head: HEAD, tip: TIP };

/** An engine that's down: every call answers 503 (engineFetch goes through ENGINE when bound). */
const env = {
  ENGINE_URL: "http://engine",
  INTERNAL_SECRET: "s",
  EngineDomain: {
    idFromName: (name: string) => name,
    get: () => ({
      fetch: () => Promise.resolve(new Response("down", { status: 503 })),
    }),
  },
};

/** A Repo DO stub that records what's noted. */
function stub() {
  const noted: Check[] = [];
  return {
    noted,
    noteCheck: (_n: number, c: Check) => {
      noted.push(c);
      return Promise.resolve();
    },
  };
}

describe("a failed mergeability check", () => {
  it("is the last delivery only at LAST_ATTEMPT", () => {
    expect(lastDelivery(fakeMessage({}, LAST_ATTEMPT))).toBe(true);
    expect(lastDelivery(fakeMessage({}, LAST_ATTEMPT - 1))).toBe(false);
    expect(lastDelivery(fakeMessage({}, 1))).toBe(false);
  });

  it("on the last delivery, is noted as error for its head and tip", async () => {
    const s = stub();
    const last = lastDelivery(fakeMessage({}, LAST_ATTEMPT));
    await check(env, s, job, 7, true, last);
    expect(s.noted).toHaveLength(1);
    const c = s.noted[0];
    expect(c?.mergeable).toBe("error");
    expect([c?.head, c?.tip, c?.size, c?.conflicts]).toEqual([
      HEAD,
      TIP,
      null,
      null,
    ]);
    expect(typeof c?.failedAt).toBe("number");
  });

  it("on an earlier delivery, throws for a retry and notes nothing", async () => {
    const s = stub();
    const last = lastDelivery(fakeMessage({}, LAST_ATTEMPT - 1));
    await expect(check(env, s, job, 7, true, last)).rejects.toThrow(
      /engine mergeability: 503/,
    );
    expect(s.noted).toHaveLength(0);
  });

  it("past the engine's caps (a 422), is noted as error at once: a retry can't change it", async () => {
    const capped = {
      ...env,
      EngineDomain: {
        idFromName: (name: string) => name,
        get: () => ({
          fetch: () =>
            Promise.resolve(
              Response.json(
                { error: "Timeout", cap: "commits" },
                { status: 422 },
              ),
            ),
        }),
      },
    };
    const s = stub();
    await check(capped, s, job, 7, true, false);
    expect(s.noted).toHaveLength(1);
    expect(s.noted[0]?.mergeable).toBe("error");
  });
});
