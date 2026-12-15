// The memory restart held for a running job (engine-size.ts restartAt, rev-engine's E2): a stop
// would end the job, its work lost and done again, so it waits for the job, but never past the
// job's deadline, when repo has refused it anyway.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { JOB_DEADLINE_MS } from "../src/engine.ts";
import { restartAt } from "../src/restart.ts";

void describe("restartAt", () => {
  void it("restarts now when no job runs", () => {
    assert.equal(restartAt([], 1_000), undefined);
  });

  void it("holds while a job runs, until the oldest job's deadline", () => {
    const now = 10 * 60_000;
    assert.equal(
      restartAt([now - 60_000, now - 120_000], now),
      now - 120_000 + JOB_DEADLINE_MS,
    );
  });

  void it("restarts now once the oldest job is past its deadline", () => {
    const now = 100 * 60_000;
    assert.equal(restartAt([now - JOB_DEADLINE_MS, now - 1], now), undefined);
  });
});
