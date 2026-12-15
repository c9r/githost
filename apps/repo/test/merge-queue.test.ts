// The merge queue over real DO SQL, with a fake MergePath: entering (ALLGREEN only, jumps for
// bypassers), groups built one at a time on the group ahead, landing re-judged on the enqueuer's
// grants, removals with GitHub's reasons, base moves, head moves, and every change arming the
// base's next deadline.
import * as ActsSql from "../src/acts/acts-sql.ts";
import type * as Acts from "../src/acts/acts.ts";
import { actOf } from "./fixtures/acts.ts";
import { describe, expect, it } from "vitest";
import * as MergeQueueActor from "../src/merge-queue/merge-queue-actor.ts";
import * as MergeQueueOps from "../src/merge-queue/merge-queue-ops.ts";
import type * as Path from "../src/merge-queue/merge-queue-path.ts";
import * as MergeQueueSql from "../src/merge-queue/merge-queue-sql.ts";
import * as MergeSql from "../src/merge/merge-sql.ts";
import * as MergeOps from "../src/merge/merge-ops.ts";
import * as ProtectionSql from "../src/protection/protection-sql.ts";
import * as Protection from "../src/protection/protection.ts";
import * as PullsOps from "../src/pulls/pulls-ops.ts";
import * as PullsSql from "../src/pulls/pulls-sql.ts";
import type * as Repo from "../src/repo/repo.ts";
import {
  AGENT,
  OWNER,
  T0,
  acting,
  eventTypes,
  queued,
  thrown,
  withAct,
  withCollab,
} from "./fixtures/collab-world.ts";

const A = "a".repeat(40);
const G1 = "1".repeat(40);
const G2 = "2".repeat(40);

const config: Protection.QueueConfig = {
  timeout: 60,
  grouping: "ALLGREEN",
  maxBuild: 5,
  maxMerge: 5,
  minMerge: 1,
  minWait: 0,
  method: "SQUASH",
};

function protect(
  access: Repo.ContextAccess,
  queue: Protection.QueueConfig | null,
  contexts: readonly string[] = [],
): void {
  ProtectionSql.put(
    access.context.sql,
    "main",
    {
      ...Protection.MIGRATED,
      reviews: null,
      checks:
        contexts.length === 0 ? null : { strict: false, contexts, runner: [] },
      mergeQueue: queue,
    },
    OWNER,
    T0,
  );
}

/** A pull from `head` onto main, with a mergeability check recorded so the gate reads it checked. */
function open(access: Repo.ContextAccess, ref: string, head: string): number {
  const n = PullsOps.openPull(
    access,
    acting(AGENT, "write", OWNER),
    {
      create: {
        title: "Change " + ref,
        head: { ref, oid: head, repoId: 1001 },
        base: { ref: "main", oid: A, repoId: 1001 },
      },
      mentions: [],
    },
    T0,
  ).number;
  const clean = { state: "clean" as const, reason: null, conflicts: [] };
  MergeSql.putCheck(access.context.sql, n, {
    head,
    tip: A,
    methods: { merge: clean, squash: clean, rebase: clean },
    owners: null,
    at: T0,
  });
  return n;
}

function world(access: Repo.ContextAccess): void {
  access.context.sql.exec(
    "INSERT INTO refs (name, oid) VALUES ('refs/heads/main', ?)",
    A,
  );
}

const owner = { actor: { accountId: OWNER, ownerId: null }, bypass: false };
const bypasser = { actor: { accountId: OWNER, ownerId: null }, bypass: true };

interface FakeCalls {
  groups: Path.GroupAsk[];
  lands: Path.LandAsk[];
  refs: Path.RefWrite[];
}

/** A MergePath answering groups in turn from `groups`, and landings with `verdict`. */
function fakePath(
  groups: Path.GroupAnswer[],
  verdict: Path.LandVerdict,
  calls: FakeCalls,
): Path.Path {
  return {
    group: (_a, ask) => {
      calls.groups.push(ask);
      const next = groups.shift();
      return next === undefined
        ? Promise.reject(new Error("no more groups"))
        : Promise.resolve(next);
    },
    prepareLand: (_a, ask) => {
      calls.lands.push(ask);
      return Promise.resolve(verdict);
    },
    applyLand: (access, ask) => {
      access.context.sql.exec(
        "UPDATE refs SET oid = ? WHERE name = ?",
        ask.groupHead,
        "refs/heads/" + ask.base,
      );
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
    writeRefs: (_a, writes) => {
      calls.refs.push(...writes);
    },
  };
}

/** The act that entered pull `number` in the queue. */
function entryAct(
  access: Repo.ContextAccess,
  number: number,
): Acts.Val | undefined {
  const { sql } = access.context;
  const entry = MergeQueueSql.selectEntry(sql, number);
  return entry?.by;
}

/** The pull's last removed_from_merge_queue timeline item: its code and detail. */
function removalOf(
  access: Repo.ContextAccess,
  number: number,
): { readonly code: unknown; readonly detail: unknown } {
  const row = access.context.sql
    .exec<{ data: string }>(
      "SELECT data FROM issue_events WHERE number = ? AND event = 'removed_from_merge_queue' " +
        "ORDER BY event_id DESC LIMIT 1",
      number,
    )
    .toArray()[0];
  const data: unknown = row === undefined ? null : JSON.parse(row.data);
  return typeof data === "object" && data !== null
    ? { code: Reflect.get(data, "code"), detail: Reflect.get(data, "detail") }
    : { code: null, detail: null };
}

/** Run the queue's due build and land messages in order (what the drain would do), `rounds` times. */
async function drain(
  access: Repo.ContextAccess,
  path: Path.Path,
  rounds = 6,
): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    const rows = access.context.sql
      .exec<{ messageId: number; payload: string }>(
        "SELECT messageId, payload FROM actor_queue WHERE type IN ('merge-queue/build', 'merge-queue/land') ORDER BY messageId LIMIT 1",
      )
      .toArray();
    const row = rows[0];
    if (row === undefined) return;
    access.context.sql.exec(
      "DELETE FROM actor_queue WHERE messageId = ?",
      row.messageId,
    );
    const message: unknown = JSON.parse(row.payload);
    await MergeQueueActor.receiveWith(
      path,
      access,
      message as MergeQueueActor.Message,
    );
  }
}

describe("merge queue: entering", () => {
  it("refuses a base without a queue, a HEADGREEN queue plainly, and a jump by someone who can't bypass", async () => {
    const out = await withCollab((access) => {
      world(access);
      const n = open(access, "a", G1);
      const calls = { groups: [], lands: [], refs: [] };
      const path = fakePath([], { ok: true }, calls);
      const none = thrown(() =>
        MergeQueueOps.enqueue(access, path, owner, n, {}, T0),
      );
      protect(access, { ...config, grouping: "HEADGREEN" });
      const headgreen = thrown(() =>
        MergeQueueOps.enqueue(access, path, owner, n, {}, T0),
      );
      protect(access, config);
      const jump = thrown(() =>
        MergeQueueOps.enqueue(access, path, owner, n, { jump: true }, T0),
      );
      const moved = thrown(() =>
        MergeQueueOps.enqueue(access, path, owner, n, { expectedHead: G2 }, T0),
      );
      return {
        none: [none.status, none.message],
        headgreen: [headgreen.status, headgreen.message],
        jump: jump.status,
        moved: moved.status,
      };
    });
    expect(out.none).toEqual([422, "main has no merge queue"]);
    expect(out.headgreen[0]).toBe(422);
    expect(out.headgreen[1]).toMatch(
      /HEADGREEN, which githost doesn't support/,
    );
    expect(out.jump).toBe(403);
    expect(out.moved).toBe(409);
  });

  it("queues in order, builds the first group at once, and arms its stall deadline", async () => {
    const out = await withCollab((access) => {
      world(access);
      protect(access, config);
      const a = open(access, "a", G1);
      const b = open(access, "b", G2);
      const calls = { groups: [], lands: [], refs: [] };
      const path = fakePath([], { ok: true }, calls);
      const first = MergeQueueOps.enqueue(access, path, owner, a, {}, T0);
      const second = MergeQueueOps.enqueue(access, path, owner, b, {}, T0);
      const again = MergeQueueOps.enqueue(access, path, owner, b, {}, T0);
      return {
        positions: [first.position, second.position, again.position],
        states: MergeQueueSql.selectBase(access.context.sql, "main").map(
          (e) => e.state,
        ),
        messages: queued(access),
        timeline: eventTypes(access).filter((t) => t.startsWith("merge_queue")),
      };
    });
    expect(out.positions).toEqual([1, 2, 2]);
    expect(out.states).toEqual(["building", "queued"]);
    expect(
      out.messages.filter((m) => m.type === "merge-queue/build"),
    ).toHaveLength(1);
    expect(out.messages).toContainEqual({
      type: "merge-queue/tick",
      scheduled: T0 + MergeQueueOps.STEP_STALL_MS,
    });
    expect(out.timeline).toEqual(["merge_queue.added", "merge_queue.added"]);
  });

  it("lets a bypasser jump to the front, rebuilding the groups behind it", async () => {
    const out = await withCollab(async (access) => {
      world(access);
      protect(access, config);
      const a = open(access, "a", G1);
      const b = open(access, "b", G2);
      const calls: FakeCalls = { groups: [], lands: [], refs: [] };
      const path = fakePath(
        [{ ok: true, oid: "3".repeat(40) }],
        { ok: true },
        calls,
      );
      MergeQueueOps.enqueue(access, path, owner, a, {}, T0);
      // a's group builds; a waits on checks it doesn't need, so it lands... stop before that:
      // b jumps while a's group exists.
      await drain(access, path, 1);
      MergeQueueOps.enqueue(access, path, bypasser, b, { jump: true }, T0);
      return {
        order: MergeQueueSql.selectBase(access.context.sql, "main").map((e) => [
          e.number,
          e.state,
        ]),
        dropped: calls.refs.filter((r) => r.new === null).map((r) => r.ref),
        a,
        b,
      };
    });
    expect(out.order[0]).toEqual([out.b, "building"]);
    expect(out.order[1]?.[0]).toBe(out.a);
    expect(out.dropped).toHaveLength(1);
  });
});

describe("merge queue: building and landing", () => {
  it("builds each group on the one ahead and lands them in order through MergePath", async () => {
    const calls: FakeCalls = { groups: [], lands: [], refs: [] };
    const out = await withCollab(async (access) => {
      world(access);
      protect(access, config);
      const a = open(access, "a", G1);
      const b = open(access, "b", G2);
      const path = fakePath(
        [
          { ok: true, oid: "3".repeat(40) },
          { ok: true, oid: "4".repeat(40) },
        ],
        { ok: true },
        calls,
      );
      MergeQueueOps.enqueue(access, path, owner, a, {}, T0);
      MergeQueueOps.enqueue(access, path, owner, b, {}, T0);
      await drain(access, path, 8);
      return {
        left: MergeQueueSql.selectBase(access.context.sql, "main").length,
        merged: [
          PullsSql.selectRow(access.context.sql, a)?.mergedAt,
          PullsSql.selectRow(access.context.sql, b)?.mergedAt,
        ],
        tip: access.context.sql
          .exec<{ oid: string }>(
            "SELECT oid FROM refs WHERE name = 'refs/heads/main'",
          )
          .one().oid,
        a,
      };
    });
    expect(calls.groups.map((g) => [g.onto, g.method])).toEqual([
      [A, "squash"],
      ["3".repeat(40), "squash"],
    ]);
    expect(calls.groups[0]?.message).toBe(`Change a (#${String(out.a)})`);
    expect(calls.lands.map((l) => [l.groupBase, l.groupHead])).toEqual([
      [A, "3".repeat(40)],
      ["3".repeat(40), "4".repeat(40)],
    ]);
    expect(out.left).toBe(0);
    expect(out.merged).toEqual([T0, T0]);
    expect(out.tip).toBe("4".repeat(40));
    // Each group's ref was written, then dropped once it landed.
    expect(calls.refs.filter((r) => r.new !== null)).toHaveLength(2);
    expect(calls.refs.filter((r) => r.new === null)).toHaveLength(2);
  });

  it("re-judges the enqueuer at landing: a refusal removes it with BRANCH_PROTECTIONS and turns auto-merge off", async () => {
    const out = await withCollab(async (access) => {
      world(access);
      protect(access, config);
      const a = open(access, "a", G1);
      const calls: FakeCalls = { groups: [], lands: [], refs: [] };
      const path = fakePath(
        [{ ok: true, oid: "3".repeat(40) }],
        {
          ok: false,
          refused: "paths",
          reason: "may not write .github/workflows/ci.yml",
        },
        calls,
      );
      const withAuto: Repo.ContextAccess = {
        ...access,
        context: {
          ...access.context,
          entity: {
            ...access.context.entity,
            settings: {
              ...access.context.entity.settings,
              allowAutoMerge: true,
            },
          },
        },
      };
      MergeOps.enableAutoMerge(
        withAuto,
        acting(OWNER, "admin"),
        a,
        { method: "squash" },
        T0,
      );
      MergeQueueOps.enqueue(access, path, owner, a, {}, T0);
      await drain(access, path, 4);
      return {
        lands: calls.lands.length,
        queued: MergeQueueSql.selectEntry(access.context.sql, a),
        merged: PullsSql.selectRow(access.context.sql, a)?.mergedAt,
        auto: MergeSql.selectAutoMerge(access.context.sql, a),
        removed: removalOf(access, a),
      };
    });
    expect(out.lands).toBe(1);
    expect(out.queued).toBeUndefined();
    expect(out.merged).toBeNull();
    expect(out.auto).toBeNull();
    expect(out.removed.code).toBe("BRANCH_PROTECTIONS");
    expect(out.removed.detail).toMatch(
      /may not write .github\/workflows\/ci.yml/,
    );
  });

  it("removes a conflicting group (MERGE_CONFLICT) and one the engine can't build three times", async () => {
    const out = await withCollab(async (access) => {
      world(access);
      protect(access, config);
      const a = open(access, "a", G1);
      const b = open(access, "b", G2);
      const calls: FakeCalls = { groups: [], lands: [], refs: [] };
      const path = fakePath(
        [
          { ok: false, conflict: ["src/a.ts", "src/b.ts"] },
          { ok: false, failed: "engine down" },
          { ok: false, failed: "engine down" },
          { ok: false, failed: "engine down" },
        ],
        { ok: true },
        calls,
      );
      MergeQueueOps.enqueue(access, path, owner, a, {}, T0);
      MergeQueueOps.enqueue(access, path, owner, b, {}, T0);
      await drain(access, path, 8);
      return {
        left: MergeQueueSql.selectBase(access.context.sql, "main").length,
        builds: calls.groups.map((g) => g.number),
        a,
        b,
      };
    });
    expect(out.builds).toEqual([out.a, out.b, out.b, out.b]);
    expect(out.left).toBe(0);
  });

  it("waits on the rule's required checks, and the tick removes a group past its timeout (CI_TIMEOUT)", async () => {
    const out = await withCollab(async (access) => {
      world(access);
      protect(access, config, ["ci/test"]);
      const a = open(access, "a", G1);
      const calls: FakeCalls = { groups: [], lands: [], refs: [] };
      const path = fakePath(
        [{ ok: true, oid: "3".repeat(40) }],
        { ok: true },
        calls,
      );
      MergeQueueOps.enqueue(access, path, owner, a, {}, T0);
      await drain(access, path, 2);
      const waiting = MergeQueueSql.selectEntry(access.context.sql, a)?.state;
      const checksAt =
        MergeQueueSql.selectEntry(access.context.sql, a)?.checksAt ?? 0;
      const due = checksAt + config.timeout * 60_000;
      // The build's stall tick was armed first and is earlier; when it runs it
      // finds nothing stalled and arms the checks' deadline in its place.
      for (const t of queued(access).filter(
        (m) => m.type === "merge-queue/tick" && m.scheduled < due,
      ))
        MergeQueueOps.tick(access, path, "main", t.scheduled, t.scheduled);
      const ticks = queued(access).filter((m) => m.type === "merge-queue/tick");
      MergeQueueOps.tick(access, path, "main", due, due);
      return {
        waiting,
        due,
        ticks,
        after: MergeQueueSql.selectEntry(access.context.sql, a),
      };
    });
    expect(out.waiting).toBe("awaiting_checks");
    expect(out.ticks.map((t) => t.scheduled)).toContain(out.due);
    expect(out.after).toBeUndefined();
  });
});

describe("merge queue: what moves under it", () => {
  it("a pushed head leaves the queue with auto-merge kept, and a deleted base clears it", async () => {
    const out = await withCollab((access) => {
      world(access);
      protect(access, config);
      const a = open(access, "a", G1);
      const b = open(access, "b", G2);
      const calls: FakeCalls = { groups: [], lands: [], refs: [] };
      const path = fakePath([], { ok: true }, calls);
      MergeQueueOps.enqueue(access, path, owner, a, {}, T0);
      MergeQueueOps.enqueue(access, path, owner, b, {}, T0);
      MergeQueueOps.headMoved(
        access,
        path,
        acting(AGENT, "write", OWNER),
        {
          number: a,
          head: "5".repeat(40),
          base: A,
          forced: false,
          pastPaths: false,
          changedPaths: [],
          keepApprovals: false,
          act: actOf(AGENT, OWNER),
        },
        T0 + 1,
      );
      const afterPush = MergeQueueSql.selectBase(
        access.context.sql,
        "main",
      ).map((e) => e.number);
      MergeQueueOps.baseMoved(access, path, "main", null, T0 + 2);
      return {
        afterPush,
        afterDelete: MergeQueueSql.selectBase(access.context.sql, "main"),
        b,
      };
    });
    expect(out.afterPush).toEqual([out.b]);
    expect(out.afterDelete).toEqual([]);
  });

  it("only the tick due now runs: a superseded one is a no-op", async () => {
    const out = await withCollab((access) => {
      world(access);
      protect(access, config);
      const a = open(access, "a", G1);
      const path = fakePath(
        [],
        { ok: true },
        { groups: [], lands: [], refs: [] },
      );
      MergeQueueOps.enqueue(access, path, owner, a, {}, T0);
      MergeQueueOps.tick(access, path, "main", T0 + 1, T0 + 1);
      return MergeQueueSql.selectEntry(access.context.sql, a)?.state;
    });
    expect(out).toBe("building");
  });

  it("verdictOf: no contexts passes; a failure fails; a missing context waits", () => {
    expect(MergeQueueOps.verdictOf([], [])).toBe("success");
    expect(
      MergeQueueOps.verdictOf(
        ["a", "b"],
        [
          { context: "a", state: "success" },
          { context: "b", state: "failure" },
        ],
      ),
    ).toBe("failure");
    expect(
      MergeQueueOps.verdictOf(["a", "b"], [{ context: "a", state: "success" }]),
    ).toBe("pending");
  });
});
