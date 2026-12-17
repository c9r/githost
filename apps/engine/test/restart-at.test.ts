// The memory restart held for a running job (engine-size.ts restartAt, rev-engine's E2): a stop
// would end the job, its work lost and done again, so it waits for the job, but never past the
// job's deadline, when repo has refused it anyway.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  JOB_DEADLINE_MAX_MS,
  JOB_DEADLINE_MS,
  jobDeadlineMs,
} from "../src/engine.ts";
import {
  BUSY_WAITS_MS,
  drained,
  restartAt,
  STALE_CEILING_MS,
  staleStop,
} from "../src/restart.ts";

void describe("restartAt", () => {
  void it("restarts now when no job runs", () => {
    assert.equal(restartAt([], 1_000), undefined);
  });

  void it("holds while a job runs, until the first job's deadline", () => {
    const now = 10 * 60_000;
    assert.equal(
      restartAt([now + JOB_DEADLINE_MS, now + 60_000], now),
      now + 60_000,
    );
  });

  void it("restarts now once a job is past its deadline", () => {
    const now = 100 * 60_000;
    assert.equal(restartAt([now, now + JOB_DEADLINE_MS], now), undefined);
  });
});

// A job's deadline grows with the packs it reads, bounded: a flat 30 minutes refused every scan of
// githost/githost (4.4 GiB) just before the engine finished it.
void describe("jobDeadlineMs", () => {
  void it("is JOB_DEADLINE_MS for a small job", () => {
    assert.equal(jobDeadlineMs(0), JOB_DEADLINE_MS);
    assert.equal(jobDeadlineMs(100 * 1024 * 1024), JOB_DEADLINE_MS);
  });

  void it("grows a minute per 128 MiB: githost/githost's scan gets over an hour", () => {
    assert.equal(
      jobDeadlineMs(4.4 * 1024 * 1024 * 1024),
      JOB_DEADLINE_MS + 35 * 60_000,
    );
  });

  void it("never passes JOB_DEADLINE_MAX_MS", () => {
    assert.equal(jobDeadlineMs(1024 ** 4), JOB_DEADLINE_MAX_MS);
  });
});

// A stop asks the engine process how many requests it serves before destroying the Container: a
// deploy's reset leaves the old instance streaming through it while the new one counts no calls.
void describe("drained", () => {
  /** The engine's answers in turn, and the waits slept between them. */
  function engine(answers: (number | undefined)[]): {
    busy: () => Promise<number | undefined>;
    slept: number[];
    asked: () => number;
  } {
    let i = 0;
    const slept: number[] = [];
    return {
      busy: () => Promise.resolve(answers[Math.min(i++, answers.length - 1)]),
      slept,
      asked: () => i,
    };
  }

  void it("waits, on a fresh instance, for the streams the process still serves", async () => {
    const e = engine([2, 1, 0]);
    let destroyed = false;
    const stop = drained(e.busy, BUSY_WAITS_MS, (ms) => {
      e.slept.push(ms);
      // Still serving while it sleeps: nothing destroyed yet.
      assert.equal(destroyed, false);
      return Promise.resolve();
    }).then((idle) => {
      destroyed = true;
      return idle;
    });
    assert.equal(await stop, true);
    assert.deepEqual(e.slept, BUSY_WAITS_MS.slice(0, 2));
  });

  void it("goes at once when the process is idle, or can't say", async () => {
    for (const answer of [0, undefined]) {
      const e = engine([answer]);
      await drained(e.busy, BUSY_WAITS_MS, (ms) => {
        e.slept.push(ms);
        return Promise.resolve();
      });
      assert.deepEqual(e.slept, []);
      assert.equal(e.asked(), 1);
    }
    assert.equal(
      await drained(() => Promise.reject(new Error("gone")), BUSY_WAITS_MS),
      false,
    );
  });

  void it("asks a fixed number of times however long the streams run, about a minute in all", async () => {
    const e = engine([1]);
    const idle = await drained(e.busy, BUSY_WAITS_MS, (ms) => {
      e.slept.push(ms);
      return Promise.resolve();
    });
    assert.equal(idle, false);
    assert.equal(e.asked(), BUSY_WAITS_MS.length);
    assert.equal(
      BUSY_WAITS_MS.reduce((a, b) => a + b, 0),
      60_000,
    );
  });
});

// A Container on an engine image a deploy replaced isn't stopped under its streams: it serves on
// until nothing runs on it, and is drained only after STALE_CEILING_MS.
void describe("staleStop", () => {
  void it("stops at once when nothing runs on it", () => {
    assert.equal(staleStop(0, 1_000, true), "now");
  });

  void it("serves on while it's busy, so new calls don't wait for its streams", () => {
    assert.equal(staleStop(0, STALE_CEILING_MS - 1, false), "serve");
  });

  void it("drains it once the ceiling has passed", () => {
    assert.equal(staleStop(0, STALE_CEILING_MS, false), "drain");
    assert.equal(staleStop(0, STALE_CEILING_MS * 2, true), "now");
  });
});
