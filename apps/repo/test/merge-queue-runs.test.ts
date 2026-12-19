// The merge queue landing several entries on one green (GitHub's max_entries_to_merge under ALLGREEN):
// the first entries whose groups passed land together in one step, at most MAX_LAND_TOGETHER; a failed
// group waits while the group ahead is undecided, since groups are cumulative and the failure may be
// the entry ahead's; the step's subrequests are pinned. Over real DO SQL with a fake MergePath, as
// merge-queue.test.ts.
import { describe, expect, it } from "vitest";
import * as CiOps from "../src/ci/ci-ops.ts";
import * as MergeQueueActor from "../src/merge-queue/merge-queue-actor.ts";
import * as MergeQueueOps from "../src/merge-queue/merge-queue-ops.ts";
import type * as Path from "../src/merge-queue/merge-queue-path.ts";
import * as MergeQueueSql from "../src/merge-queue/merge-queue-sql.ts";
import * as MergeSql from "../src/merge/merge-sql.ts";
import * as Protection from "../src/protection/protection.ts";
import * as PullsOps from "../src/pulls/pulls-ops.ts";
import * as PullsSql from "../src/pulls/pulls-sql.ts";
import type * as Repo from "../src/repo/repo.ts";
import { ALARM_BUDGETS } from "../src/routes.ts";
import * as Rules from "./fixtures/rules.ts";
import {
  ALL_WRITE,
  AGENT,
  OWNER,
  T0,
  acting,
  withCollab,
} from "./fixtures/collab-world.ts";

const A = "a".repeat(40);
const CHECK = "ci/test";

const config = (
  more: Partial<Protection.QueueConfig>,
): Protection.QueueConfig => ({
  timeout: 60,
  grouping: "ALLGREEN",
  maxBuild: 10,
  maxMerge: 10,
  minMerge: 1,
  minWait: 0,
  method: "SQUASH",
  ...more,
});

const owner: MergeQueueOps.Enterer = {
  acting: acting(OWNER, "admin"),
  bypass: false,
  reviewers: ALL_WRITE,
};

const LANDS: Path.LandVerdict = {
  ok: true,
  acting: acting(OWNER, "admin"),
  bypass: false,
  reviewers: ALL_WRITE,
};

/** The nth pull's head and the nth group's head: distinct, valid oids. */
const headOf = (n: number): string => n.toString(16).padStart(40, "b");
const groupOf = (n: number): string => n.toString(16).padStart(40, "c");

/** ci/test's verdict at `oid`: the ci aspect settles the queue's groups there, in its transaction. */
function status(
  access: Repo.ContextAccess,
  oid: string,
  state: "success" | "failure" | "pending",
): void {
  CiOps.createStatus(
    access,
    acting(AGENT, "write", OWNER),
    oid,
    { state, context: CHECK },
    T0,
  );
}

/** main with a queue and ci/test required, and `count` pulls whose own heads passed, queued in order. */
function queueUp(
  access: Repo.ContextAccess,
  path: Path.Path,
  count: number,
  more: Partial<Protection.QueueConfig> = {},
): number[] {
  access.context.sql.exec(
    "INSERT INTO refs (name, oid) VALUES ('refs/heads/main', ?)",
    A,
  );
  Rules.put(
    access.context.sql,
    "main",
    {
      ...Protection.MIGRATED,
      reviews: null,
      checks: { strict: false, contexts: [CHECK], runner: [] },
      mergeQueue: config(more),
    },
    OWNER,
    T0,
  );
  const numbers: number[] = [];
  for (let i = 1; i <= count; i += 1) {
    const head = headOf(i);
    const n = PullsOps.openPull(
      access,
      acting(AGENT, "write", OWNER),
      {
        create: {
          title: "Change " + String(i),
          head: { ref: "c" + String(i), oid: head, repoId: 1001 },
          base: { ref: "main", oid: A, repoId: 1001 },
        },
        mentions: [],
      },
      T0,
    ).number;
    const clean = {
      state: "clean" as const,
      reason: null,
      conflicts: [],
      conflictCount: 0,
    };
    MergeSql.putCheck(access.context.sql, n, {
      head,
      tip: A,
      methods: { merge: clean, squash: clean, rebase: clean },
      owners: null,
      at: T0,
    });
    status(access, head, "success");
    numbers.push(n);
  }
  for (const n of numbers)
    MergeQueueOps.enqueue(access, path, owner, n, {}, T0);
  return numbers;
}

interface Calls {
  /** Each landing step's entries, by pull number, in the order prepared. */
  readonly steps: number[][];
  readonly prepared: number[];
  /** What a prepare kept and neither an apply nor forgetLand let go of, as MergePath's `landing` map. */
  readonly kept: Set<number>;
}

const newCalls = (): Calls => ({ steps: [], prepared: [], kept: new Set() });

/**
 * A MergePath whose nth build answers groupOf(n), whose prepare answers `verdictOf(number)` after
 * `beforePrepare`, and whose apply moves main as MergePath's does: compared with the group's base,
 * "moved" when it isn't there.
 */
function fakePath(
  calls: Calls,
  verdictOf: (number: number) => Path.LandVerdict = () => LANDS,
  beforePrepare: (access: Repo.ContextAccess) => void = () => undefined,
): Path.Path {
  let built = 0;
  return {
    group: () => {
      built += 1;
      return Promise.resolve({
        ok: true,
        oid: groupOf(built),
        login: "mona",
      });
    },
    prepareLand: (access, ask) => {
      beforePrepare(access);
      calls.prepared.push(ask.number);
      calls.kept.add(ask.number);
      return Promise.resolve(verdictOf(ask.number));
    },
    forgetLand: (ask) => {
      calls.kept.delete(ask.number);
    },
    applyLand: (access, ask) => {
      calls.kept.delete(ask.number);
      const moved = access.context.sql.exec(
        "UPDATE refs SET oid = ? WHERE name = ? AND oid = ?",
        ask.groupHead,
        "refs/heads/" + ask.base,
        ask.groupBase,
      ).rowsWritten;
      if (moved === 0) return "moved";
      PullsSql.update(access.context.sql, {
        number: ask.number,
        merged: {
          at: T0,
          by: ask.enqueuer,
          oid: ask.groupHead,
          method: ask.method,
        },
      });
      return "ok";
    },
    writeRefs: () => undefined,
  };
}

/** Run the queue's build and land messages in order, recording each landing step's entries. */
async function drain(
  access: Repo.ContextAccess,
  path: Path.Path,
  calls: Calls,
  rounds = 30,
): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    const row = access.context.sql
      .exec<{ messageId: number; payload: string }>(
        "SELECT messageId, payload FROM actor_queue WHERE type IN ('merge-queue/build', 'merge-queue/land') ORDER BY messageId LIMIT 1",
      )
      .toArray()[0];
    if (row === undefined) return;
    access.context.sql.exec(
      "DELETE FROM actor_queue WHERE messageId = ?",
      row.messageId,
    );
    const message: unknown = JSON.parse(row.payload);
    const before = calls.prepared.length;
    await MergeQueueActor.receiveWith(
      path,
      access,
      message as MergeQueueActor.Message,
    );
    if (calls.prepared.length > before)
      calls.steps.push(calls.prepared.slice(before));
  }
}

/** Each entry of main's queue: its pull and state. */
function states(access: Repo.ContextAccess): [number, string][] {
  return MergeQueueSql.selectBase(access.context.sql, "main").map((e) => [
    e.number,
    e.state,
  ]);
}

function tip(access: Repo.ContextAccess): string {
  return access.context.sql
    .exec<{ oid: string }>(
      "SELECT oid FROM refs WHERE name = 'refs/heads/main'",
    )
    .one().oid;
}

function mergedOf(
  access: Repo.ContextAccess,
  numbers: readonly number[],
): boolean[] {
  return numbers.map(
    (n) =>
      (PullsSql.selectRow(access.context.sql, n)?.mergedAt ?? null) !== null,
  );
}

/** The base's armed tick, run at `now` (or its due time, when that's later). */
function tickNow(
  access: Repo.ContextAccess,
  path: Path.Path,
  now: number,
): void {
  const due = access.context.sql
    .exec<{ due: number }>(
      "SELECT due FROM merge_queue_ticks WHERE base = 'main'",
    )
    .toArray()[0]?.due;
  if (due !== undefined)
    MergeQueueOps.tick(access, path, "main", due, Math.max(due, now));
}

/** The pull's last removal from the queue, as its timeline has it: its code, or null. */
function removalCode(access: Repo.ContextAccess, number: number): unknown {
  const row = access.context.sql
    .exec<{ data: string }>(
      "SELECT data FROM issue_events WHERE number = ? AND event = 'removed_from_merge_queue' ORDER BY event_id DESC LIMIT 1",
      number,
    )
    .toArray()[0];
  const data: unknown = row === undefined ? null : JSON.parse(row.data);
  return typeof data === "object" && data !== null
    ? Reflect.get(data, "code")
    : null;
}

describe("merge queue: landing a run of passed groups", () => {
  it("lands three together, in one step, once the first group passes after the two behind it", async () => {
    const calls = newCalls();
    const out = await withCollab(async (access) => {
      const path = fakePath(calls);
      const numbers = queueUp(access, path, 3);
      await drain(access, path, calls);
      const built = states(access);
      // The later groups pass first: nothing lands while the first is pending.
      status(access, groupOf(3), "success");
      status(access, groupOf(2), "success");
      await drain(access, path, calls);
      const waiting = { states: states(access), steps: calls.steps.length };
      status(access, groupOf(1), "success");
      await drain(access, path, calls);
      return {
        numbers,
        built,
        waiting,
        merged: mergedOf(access, numbers),
        tip: tip(access),
        left: states(access),
      };
    });
    const [a, b, c] = out.numbers;
    expect(out.built).toEqual([
      [a, "awaiting_checks"],
      [b, "awaiting_checks"],
      [c, "awaiting_checks"],
    ]);
    expect(out.waiting).toEqual({
      states: [
        [a, "awaiting_checks"],
        [b, "mergeable"],
        [c, "mergeable"],
      ],
      steps: 0,
    });
    expect(calls.steps).toEqual([[a, b, c]]);
    expect(out.merged).toEqual([true, true, true]);
    expect(out.tip).toBe(groupOf(3));
    expect(out.left).toEqual([]);
  });

  it("lands as many as max_entries_to_merge in a step (2), then the rest in the next", async () => {
    const calls = newCalls();
    const out = await withCollab(async (access) => {
      const path = fakePath(calls);
      const numbers = queueUp(access, path, 3, { maxMerge: 2 });
      await drain(access, path, calls);
      for (const g of [3, 2, 1]) status(access, groupOf(g), "success");
      await drain(access, path, calls);
      return { numbers, merged: mergedOf(access, numbers), tip: tip(access) };
    });
    const [a, b, c] = out.numbers;
    expect(calls.steps).toEqual([[a, b], [c]]);
    expect(out.merged).toEqual([true, true, true]);
    expect(out.tip).toBe(groupOf(3));
  });

  it("lands at most MAX_LAND_TOGETHER (5) a step, whatever max_entries_to_merge says", async () => {
    const calls = newCalls();
    const out = await withCollab(async (access) => {
      const path = fakePath(calls);
      const numbers = queueUp(access, path, 7, { maxMerge: 50 });
      await drain(access, path, calls);
      for (const g of [7, 6, 5, 4, 3, 2, 1])
        status(access, groupOf(g), "success");
      await drain(access, path, calls);
      return { numbers, merged: mergedOf(access, numbers), tip: tip(access) };
    });
    expect(MergeQueueOps.MAX_LAND_TOGETHER).toBe(5);
    expect(calls.steps.map((s) => s.length)).toEqual([5, 2]);
    expect(calls.steps.flat()).toEqual(out.numbers);
    expect(out.merged.every(Boolean)).toBe(true);
    expect(out.tip).toBe(groupOf(7));
  });

  it("an enqueuer refused mid-run: those ahead land, it leaves (BRANCH_PROTECTIONS), and the one behind is rebuilt on the new tip", async () => {
    const calls = newCalls();
    let refused = -1;
    const out = await withCollab(async (access) => {
      const path = fakePath(calls, (n) =>
        n === refused
          ? { ok: false, refused: "merge", reason: "no longer may merge" }
          : LANDS,
      );
      const numbers = queueUp(access, path, 3);
      refused = numbers[1] ?? -1;
      await drain(access, path, calls);
      for (const g of [3, 2, 1]) status(access, groupOf(g), "success");
      await drain(access, path, calls, 2);
      const third = MergeQueueSql.selectEntry(
        access.context.sql,
        numbers[2] ?? 0,
      );
      return {
        numbers,
        merged: mergedOf(access, numbers),
        removed: removalCode(access, refused),
        tip: tip(access),
        third: [third?.state, third?.groupBase],
      };
    });
    const [a, b] = out.numbers;
    // The prepares stopped at the refusal: the third's was never asked. The refused one's was let go of.
    expect(calls.steps).toEqual([[a, b]]);
    expect(calls.kept.size).toBe(0);
    expect(out.merged).toEqual([true, false, false]);
    expect(out.removed).toBe("BRANCH_PROTECTIONS");
    expect(out.tip).toBe(groupOf(1));
    // Its group held the refused change: it's rebuilt on the first's (main's new tip), and judged again.
    expect(out.third).toEqual(["awaiting_checks", groupOf(1)]);
  });

  it("a base moved between prepare and apply lands none of the run, and every group is rebuilt on it", async () => {
    const calls = newCalls();
    const PUSHED = "d".repeat(40);
    let push = false;
    const out = await withCollab(async (access) => {
      const path = fakePath(
        calls,
        () => LANDS,
        (on) => {
          // Someone who may bypass the rule pushes main while the landing's prepares are out.
          if (push)
            on.context.sql.exec(
              "UPDATE refs SET oid = ? WHERE name = 'refs/heads/main'",
              PUSHED,
            );
        },
      );
      const numbers = queueUp(access, path, 2);
      await drain(access, path, calls);
      for (const g of [2, 1]) status(access, groupOf(g), "success");
      push = true;
      await drain(access, path, calls, 1);
      return {
        numbers,
        merged: mergedOf(access, numbers),
        tip: tip(access),
        left: states(access),
      };
    });
    const [a, b] = out.numbers;
    expect(calls.steps).toEqual([[a, b]]);
    // Neither applied: what both prepares kept was let go of.
    expect(calls.kept.size).toBe(0);
    expect(out.merged).toEqual([false, false]);
    expect(out.tip).toBe(PUSHED);
    expect(out.left).toEqual([
      [a, "building"],
      [b, "queued"],
    ]);
  });

  it("a group whose check reran mid-run stops the run there: those ahead land, it waits, and those behind it land later", async () => {
    const calls = newCalls();
    const out = await withCollab(async (access) => {
      const path = fakePath(calls);
      const numbers = queueUp(access, path, 3);
      await drain(access, path, calls);
      for (const g of [3, 2, 1]) status(access, groupOf(g), "success");
      // The step is queued with all three locked; the second group's check reruns before it runs.
      status(access, groupOf(2), "pending");
      await drain(access, path, calls, 1);
      return {
        numbers,
        merged: mergedOf(access, numbers),
        tip: tip(access),
        left: states(access),
      };
    });
    const [a, b, c] = out.numbers;
    expect(calls.steps).toEqual([[a, b, c]]);
    expect(out.merged).toEqual([true, false, false]);
    expect(out.tip).toBe(groupOf(1));
    expect(out.left).toEqual([
      [b, "awaiting_checks"],
      [c, "mergeable"],
    ]);
  });
});

describe("merge queue: a failed group judged by the one ahead", () => {
  it("the second failing while the first is pending waits (UNMERGEABLE, waiting ahead); when the first passes it lands, the second leaves, and the third is rebuilt on the first", async () => {
    const calls = newCalls();
    const out = await withCollab(async (access) => {
      const path = fakePath(calls);
      const numbers = queueUp(access, path, 3);
      await drain(access, path, calls);
      status(access, groupOf(2), "failure");
      status(access, groupOf(3), "failure");
      tickNow(access, path, T0 + 1);
      await drain(access, path, calls);
      const held = {
        states: states(access),
        shown: MergeQueueOps.readQueue(access, "main").entries.map((e) => [
          e.state,
          e.waitingAhead,
        ]),
        due: access.context.sql
          .exec<{ due: number }>(
            "SELECT due FROM merge_queue_ticks WHERE base = 'main'",
          )
          .toArray()[0]?.due,
      };
      status(access, groupOf(1), "success");
      tickNow(access, path, T0 + 2);
      await drain(access, path, calls);
      const third = MergeQueueSql.selectEntry(
        access.context.sql,
        numbers[2] ?? 0,
      );
      return {
        numbers,
        held,
        merged: mergedOf(access, numbers),
        removed: numbers.map((n) => removalCode(access, n)),
        third: [third?.state, third?.groupBase],
      };
    });
    const [a, b, c] = out.numbers;
    expect(out.held.states).toEqual([
      [a, "awaiting_checks"],
      [b, "failed"],
      [c, "failed"],
    ]);
    expect(out.held.shown).toEqual([
      ["AWAITING_CHECKS", false],
      ["UNMERGEABLE", true],
      ["UNMERGEABLE", true],
    ]);
    // Waiting arms no tick of its own: the next is the first group's check timeout.
    expect(out.held.due).toBeGreaterThan(T0 + 59 * 60_000);
    expect(out.merged).toEqual([true, false, false]);
    expect(out.removed).toEqual([null, "CI_FAILURE", null]);
    // The third, which failed for the second's change, is rebuilt without it on the first's group.
    expect(out.third).toEqual(["awaiting_checks", groupOf(1)]);
  });

  it("the first failing leaves; those failed behind it are rebuilt without it rather than removed", async () => {
    const calls = newCalls();
    const out = await withCollab(async (access) => {
      const path = fakePath(calls);
      const numbers = queueUp(access, path, 3);
      await drain(access, path, calls);
      for (const g of [3, 2, 1]) status(access, groupOf(g), "failure");
      tickNow(access, path, T0 + 1);
      await drain(access, path, calls);
      return {
        numbers,
        removed: numbers.map((n) => removalCode(access, n)),
        left: MergeQueueSql.selectBase(access.context.sql, "main").map((e) => [
          e.number,
          e.state,
          e.groupBase,
        ]),
      };
    });
    const [, b, c] = out.numbers;
    expect(out.removed).toEqual(["CI_FAILURE", null, null]);
    expect(out.left).toEqual([
      [b, "awaiting_checks", A],
      [c, "awaiting_checks", groupOf(4)],
    ]);
  });

  it("a flaky failure of the second group, with the first passed, removes the second, as GitHub's queue does", async () => {
    const calls = newCalls();
    const out = await withCollab(async (access) => {
      const path = fakePath(calls);
      const numbers = queueUp(access, path, 2);
      await drain(access, path, calls);
      // The first passes and is locked to land (its step not run yet) as the second's check fails.
      status(access, groupOf(1), "success");
      status(access, groupOf(2), "failure");
      tickNow(access, path, T0 + 1);
      await drain(access, path, calls);
      return {
        numbers,
        removed: numbers.map((n) => removalCode(access, n)),
        merged: mergedOf(access, numbers),
      };
    });
    expect(out.removed).toEqual([null, "CI_FAILURE"]);
    expect(out.merged).toEqual([true, false]);
  });
});

describe("merge queue: timeouts", () => {
  it("a tick times out only the first stuck entry; the one behind is rebuilt and judged on its own checks again", async () => {
    const calls = newCalls();
    const out = await withCollab(async (access) => {
      const path = fakePath(calls);
      const numbers = queueUp(access, path, 2);
      await drain(access, path, calls);
      // Both groups past their timeout.
      access.context.sql.exec(
        "UPDATE merge_queue_entries SET checks_at = ?",
        T0 - 61 * 60_000,
      );
      tickNow(access, path, T0 + 1);
      const second = MergeQueueSql.selectEntry(
        access.context.sql,
        numbers[1] ?? 0,
      );
      return {
        numbers,
        removed: numbers.map((n) => removalCode(access, n)),
        second: second?.state,
      };
    });
    expect(out.removed).toEqual(["CI_TIMEOUT", null]);
    expect(out.second).toBe("building");
  });
});

describe("merge queue: the landing's subrequests", () => {
  it("pins merge-queue/land's cost to MAX_LAND_TOGETHER prepares, within the repo's alarm budget", () => {
    expect(MergeQueueOps.LAND_SUBREQUESTS_PER_ENTRY).toBe(7);
    expect(MergeQueueOps.LAND_SUBREQUESTS).toBe(
      MergeQueueOps.MAX_LAND_TOGETHER *
        MergeQueueOps.LAND_SUBREQUESTS_PER_ENTRY,
    );
    expect(MergeQueueActor.policies["merge-queue/land"].cost).toBe(
      MergeQueueOps.LAND_SUBREQUESTS,
    );
    expect(MergeQueueOps.LAND_SUBREQUESTS).toBeLessThanOrEqual(
      ALARM_BUDGETS.RepoDomain,
    );
  });
});
