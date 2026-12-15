// A Container job's polls (job-poll.ts, rev-engine's E2): soon at first, then further apart, never
// past 30 s, and never so far apart that the Container's idle timeout stops it between two.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { pollDelay } from "../src/job-poll.ts";

void describe("pollDelay", () => {
  void it("starts at a second and doubles, up to 30 s", () => {
    assert.deepEqual(
      [0, 1, 2, 3, 4, 5, 6, 40].map((n) => pollDelay(n, 10 * 60_000)),
      [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000],
    );
  });

  void it("polls within half the idle timeout, so polls keep a running job's Container up", () => {
    assert.equal(pollDelay(10, 20_000), 10_000);
    assert.equal(pollDelay(10, 1_000), 1_000, "never under a second");
  });
});
