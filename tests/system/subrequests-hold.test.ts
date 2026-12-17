// How the count holds a request that ran beside an alarm (#74): within one Durable Object, workerd
// parents an alarm's calls under a request the object took meanwhile, so a request's calls that
// start during an alarm are shared. No serve: invocations as the trace would give them.
import { deepStrictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import * as MergeQueueOps from "../../apps/repo/src/merge-queue/queue-land.ts";
import * as Repo from "../../apps/repo/src/routes.ts";
import { type Invocation, holdCount } from "./subrequests.ts";

/** The repo's alarm budget, as the count holds a repo alarm to it. */
const ALARM = Math.max(...Object.values(Repo.ALARM_BUDGETS));

function alarm(
  start: number,
  end: number,
  calls: number,
  worker = "githost-repo",
): Invocation {
  return invocation(worker, "alarm", null, start, end, calls);
}

/** A report of a pack job: `POST /packs/jobs/:job_id`, whose bound is 0. */
function report(start: number, end: number, at: readonly number[]): Invocation {
  return invocation(
    "githost-repo",
    "POST",
    "https://repo/packs/jobs/j1",
    start,
    end,
    at.length,
    at,
  );
}

function invocation(
  worker: string,
  name: string,
  url: string | null,
  start: number,
  end: number,
  n: number,
  at: readonly number[] = Array.from({ length: n }, (_, i) => start + i),
): Invocation {
  const calls = at.map(() => "durable_object_subrequest");
  return {
    worker,
    name,
    url,
    subrequests: calls.length,
    calls,
    callsAt: at,
    start,
    end,
  };
}

const overOf = (invs: Invocation[]): Invocation[] =>
  holdCount(invs).over.map((e) => e.invocation);

void describe("a request beside an alarm", () => {
  void it("isn't held to the calls an alarm made while it ran", () => {
    // sys-battery's case: a report that makes none, six calls of the alarm's parented under it.
    const r = report(10, 50, [11, 12, 20, 30, 40, 41]);
    deepStrictEqual(overOf([alarm(5, 60, 3), r]), []);
  });

  void it("is held to its bound on the calls no alarm was running for", () => {
    const r = report(10, 80, [70]);
    deepStrictEqual(overOf([alarm(5, 60, 3), r]), [r]);
  });

  void it("is over, with the alarm, when the two together make more than both may", () => {
    // Whichever of them made the shared calls, the pair made more than its bounds sum to.
    const r = report(10, 50, [11, 12]);
    const a = alarm(5, 60, ALARM);
    const { over } = holdCount([a, r]);
    deepStrictEqual(
      over.map((e) => e.invocation),
      [r],
    );
    deepStrictEqual(
      over.map((e) => [e.counted, e.bound]),
      [[ALARM + 2, ALARM]],
    );
  });

  void it("reports a request it shared, even one within its bounds", () => {
    const r = report(10, 50, [11, 20]);
    const { shared, over } = holdCount([alarm(5, 60, 3), r]);
    deepStrictEqual(over, []);
    deepStrictEqual(
      shared.map((h) => [h.invocation, h.own, h.bound, h.counted, h.alarms]),
      [[r, 0, 0, 5, 1]],
    );
  });

  void it("shares nothing with another Worker's alarm", () => {
    const r = report(10, 50, [20]);
    deepStrictEqual(overOf([alarm(5, 60, 0, "githost-auth"), r]), [r]);
  });

  void it("shares nothing with an alarm that ran before or after it", () => {
    const r = report(10, 50, [20]);
    deepStrictEqual(overOf([alarm(0, 5, 0), alarm(55, 60, 0), r]), [r]);
  });

  void it("holds the merge queue's landing of five entries in one step within the alarm's budget", () => {
    // merge-queue/land: MergePath's prepare for each of MAX_LAND_TOGETHER entries landing together.
    const a = alarm(5, 60, MergeQueueOps.LAND_SUBREQUESTS);
    deepStrictEqual(MergeQueueOps.MAX_LAND_TOGETHER, 5);
    deepStrictEqual(overOf([a]), []);
  });

  void it("holds an alarm to its own budget alone", () => {
    const a = alarm(5, 60, ALARM + 1);
    deepStrictEqual(overOf([a, report(10, 50, [])]), [a]);
  });
});
