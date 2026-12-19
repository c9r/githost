import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type Run, keep, standing } from "./keep.ts";
import { GitHub } from "./watch.ts";

const T0 = Date.parse("2026-12-19T06:00:00Z");
const at = (minute: number) => new Date(T0 + minute * 60_000).toISOString();

/** A run; one in progress got its machine at `since` (minutes after T0). */
const run = (
  id: number,
  status: string,
  event = "workflow_dispatch",
  display_title = "watch",
  since = 0,
): Run => ({
  id,
  status,
  event,
  display_title,
  run_started_at: status === "queued" ? null : at(since),
});

void describe("standing", () => {
  const me = { id: 100, event: "workflow_dispatch" };
  /** Ten minutes after T0, when runs started at T0 have been up long enough. */
  const leaves = (who: typeof me, ...runs: Run[]) =>
    standing(who, runs, T0 + 10 * 60_000).leave !== undefined;

  void it("leaves for a newer run once it's up, and not before", () => {
    assert.equal(leaves(me, run(101, "in_progress")), true);
    assert.equal(leaves(me, run(101, "in_progress", "push")), true);
    assert.equal(leaves(me, run(101, "queued")), false);
    assert.equal(leaves(me, run(101, "completed")), false);
    assert.equal(leaves(me, run(100, "in_progress")), false, "itself");
  });

  void it("stays until the newer run has been up long enough to have checked", () => {
    const newer = [run(101, "in_progress", "push", "watch", 0)];
    assert.equal(standing(me, newer, T0 + 6 * 60_000).leave, undefined);
    assert.equal(
      standing(me, newer, T0 + 6 * 60_000).nextComing,
      true,
      "and starts no other meanwhile",
    );
    assert.notEqual(standing(me, newer, T0 + 7 * 60_000).leave, undefined);
  });

  void it("stays for an older run and for a drill", () => {
    assert.equal(leaves(me, run(99, "in_progress")), false);
    assert.equal(
      leaves(me, run(101, "in_progress", "workflow_dispatch", "watch drill")),
      false,
    );
  });

  void it("of a scheduled run and another, exactly one leaves, whichever came first", () => {
    for (const [scheduled, other] of [
      [101, 100],
      [100, 101],
    ] as const) {
      const a = run(scheduled, "in_progress", "schedule");
      const b = run(other, "in_progress");
      assert.equal(leaves(a, b), true, "the scheduled one");
      assert.equal(leaves(b, a), false, "the other");
    }
    const first = run(100, "in_progress", "schedule");
    const second = run(101, "in_progress", "schedule");
    assert.equal(leaves(first, second), false);
    assert.equal(leaves(second, first), true);
  });

  void it("knows the next run is coming", () => {
    const coming = (r: Run) => standing(me, [r], T0).nextComing;
    assert.equal(coming(run(101, "queued")), true);
    assert.equal(coming(run(101, "queued", "schedule")), false);
    assert.equal(coming(run(101, "completed")), false);
  });
});

void describe("keep", () => {
  const MIN = 60_000;

  /** Keeps watch on a clock of its own. `answer` gives GitHub's state at a minute, or an HTTP status it fails with. */
  async function kept(
    answer: (minute: number, dispatched: number[]) => Run[] | number | "off",
    check: (minute: number) => void = () => {},
  ) {
    let clock = 0;
    const checked: number[] = [];
    const dispatched: number[] = [];
    const github = new GitHub(
      "https://api.github.test",
      "t",
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : input);
        const now = answer(clock / MIN, dispatched);
        if (typeof now === "number") return new Response("{}", { status: now });
        if (init?.method === "POST") {
          assert.equal(init.body, JSON.stringify({ ref: "main" }));
          dispatched.push(clock / MIN);
          return new Response(null, { status: 204 });
        }
        return Response.json(
          url.pathname.endsWith("/runs")
            ? { workflow_runs: now === "off" ? [] : now }
            : { state: now === "off" ? "disabled_manually" : "active" },
        );
      },
    );
    const end = await keep({
      me: { id: 100, event: "push" },
      github,
      repo: "o/r",
      ref: "main",
      check: async () => {
        checked.push(clock / MIN);
        clock += MIN; // a check takes time, and the next still comes five minutes after it began
        check(clock / MIN);
      },
      everyMs: 5 * MIN,
      handOverMs: 60 * MIN,
      endMs: 90 * MIN,
      now: () => T0 + clock,
      sleep: async (ms) => {
        clock += ms;
      },
      say: () => {},
    });
    return { end, checked, dispatched };
  }

  void it("checks every five minutes, starts the next run once, and leaves when that one is up", async () => {
    const { end, checked, dispatched } = await kept((minute, sent) =>
      sent.length === 0
        ? []
        : [
            minute < 75
              ? run(101, "queued")
              : run(101, "in_progress", "workflow_dispatch", "watch", 75),
          ],
    );
    assert.equal(end, "left");
    assert.deepEqual(dispatched, [60]);
    assert.deepEqual(
      checked,
      Array.from({ length: 17 }, (_, i) => i * 5),
      "also while the next run waits for a machine, and in its first minutes",
    );
  });

  void it("starts another when the next run ended without taking over", async () => {
    const { dispatched } = await kept((_minute, sent) =>
      sent.map((minute, i) =>
        i === 0
          ? run(101, "completed")
          : run(101 + i, "in_progress", "workflow_dispatch", "watch", minute),
      ),
    );
    assert.deepEqual(
      dispatched,
      [60, 65],
      "the second, and no third while it settles",
    );
  });

  void it("keeps checking while GitHub or a check fails, and says when its time is up", async () => {
    const { end, checked, dispatched } = await kept(
      () => 502,
      () => {
        throw new Error("no network");
      },
    );
    assert.equal(end, "time is up");
    assert.equal(checked.length, 19);
    assert.deepEqual(dispatched, []);
  });

  void it("stops within a round of the workflow being turned off", async () => {
    const { end, checked } = await kept((minute) => (minute < 10 ? [] : "off"));
    assert.equal(end, "off");
    assert.deepEqual(checked, [0, 5]);
  });
});
