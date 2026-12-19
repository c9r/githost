// The overlaps aspect (MECHANISMS.md §5), over real DO SQL: merge/compute writes a pull request's
// branch row from mergeability's paths (+0 engine calls) and its `overlaps` check run, by
// githost[bot], neutral either way; the first of two pull requests hears of the second without a
// push; a merge takes its row away and the other's check stops naming it; one line of work never
// overlaps; past a page the check goes on in a queued step; a measure unchanged writes nothing.
import { GITHOST_ID } from "@githost/directory/read";
import type { CodeActions } from "@githost/engine/contract";
import { describe, expect, it } from "vitest";
import * as CiSql from "../src/ci/ci-sql.ts";
import type * as Ci from "../src/ci/ci.ts";
import type * as Engine from "../src/repo/engine-port.ts";
import type * as Inbox from "../src/inbox/inbox.ts";
import * as IssuesOps from "../src/issues/issues-ops.ts";
import * as IssuesSql from "../src/issues/issues-sql.ts";
import * as MergeActor from "../src/merge/merge-actor.ts";
import * as MergeSql from "../src/merge/merge-sql.ts";
import * as Overlaps from "../src/overlaps/overlaps.ts";
import * as OverlapsActor from "../src/overlaps/overlaps-actor.ts";
import * as OverlapsOps from "../src/overlaps/overlaps-ops.ts";
import * as OverlapsSql from "../src/overlaps/overlaps-sql.ts";
import * as PullsOps from "../src/pulls/pulls-ops.ts";
import * as RefsOps from "../src/refs/refs-ops.ts";
import type * as Refs from "../src/refs/refs.ts";
import { ZERO_OID } from "../src/refs/refs.ts";
import type * as Repo from "../src/repo/repo.ts";
import {
  AGENT,
  OWNER,
  PERSON,
  T0,
  acting,
  withCollab,
} from "./fixtures/collab-world.ts";
import { actBy } from "./fixtures/acts.ts";
import { noEngine, type EngineCall } from "./fixtures/engine-fake.ts";

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const D = "d".repeat(40);
const E = "e".repeat(40);

type Paths = CodeActions["mergeability"]["answer"]["paths"];

/** `access` whose engine answers mergeability with each head's paths (by `theirs`), recording calls. */
function measuring(
  access: Repo.ContextAccess,
  byHead: Record<string, Paths>,
  calls: EngineCall[],
): Repo.ContextAccess {
  const engine: Engine.Port = {
    ...noEngine,
    code<T>(
      _granted: unknown,
      action: string,
      params: Engine.Params,
    ): Promise<Engine.Answer<T>> {
      calls.push({ action: action as EngineCall["action"], params });
      if (action !== "mergeability")
        return Promise.reject(new Error("unexpected engine call: " + action));
      const head = (params as { theirs: string }).theirs;
      const answer: Engine.Answer<CodeActions["mergeability"]["answer"]> = {
        ok: true,
        value: {
          merge: { state: "clean", conflicts: [], conflictsTotal: 0 },
          squash: { state: "clean", conflicts: [], conflictsTotal: 0 },
          rebase: { state: "clean", conflicts: [], conflictsTotal: 0 },
          ...(byHead[head] === undefined ? {} : { paths: byHead[head] }),
        },
      };
      return Promise.resolve(answer as Engine.Answer<T>);
    },
  };
  return {
    ...access,
    context: { ...access.context, ports: { ...access.context.ports, engine } },
  };
}

const paths = (...p: string[]): Paths => ({ paths: p, truncated: false });

/** The repository's refs: main at A, and each branch at its head. */
function seed(
  access: Repo.ContextAccess,
  branches: Record<string, string>,
): void {
  for (const [name, oid] of Object.entries({ main: A, ...branches }))
    access.context.sql.exec(
      "INSERT INTO refs (name, oid) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET oid = excluded.oid",
      "refs/heads/" + name,
      oid,
    );
}

function openPull(
  access: Repo.ContextAccess,
  head: string,
  oid: string,
  base = "main",
  baseOid = A,
): number {
  return PullsOps.openPull(
    access,
    acting(AGENT, "write", OWNER),
    {
      create: {
        title: "Work on " + head,
        head: { ref: head, oid, repoId: 1001 },
        base: { ref: base, oid: baseOid, repoId: 1001 },
      },
      mentions: [],
    },
    T0,
  ).number;
}

async function compute(
  access: Repo.ContextAccess,
  number: number,
): Promise<void> {
  await MergeActor.receive(
    { context: access.context },
    { type: "merge/compute", number },
  );
}

/** Run every queued overlaps/check, in order, until none is left (a bounded number of rounds). */
async function drainChecks(access: Repo.ContextAccess): Promise<number> {
  let ran = 0;
  for (let round = 0; round < 100; round++) {
    const rows = access.context.sql
      .exec<{ messageId: number; payload: string }>(
        "SELECT messageId, payload FROM actor_queue WHERE type = 'overlaps/check' ORDER BY messageId LIMIT 1",
      )
      .toArray();
    const row = rows[0];
    if (row === undefined) return ran;
    access.context.sql.exec(
      "DELETE FROM actor_queue WHERE messageId = ?",
      row.messageId,
    );
    await OverlapsActor.receive(
      { context: access.context },
      JSON.parse(row.payload) as OverlapsActor.Message,
    );
    ran++;
  }
  throw new Error("overlaps/check didn't settle in 100 steps");
}

/** The `overlaps` check run at `head`, if any. */
function checkAt(
  access: Repo.ContextAccess,
  head: string,
): Ci.CheckVal | undefined {
  return CiSql.selectCheckNamed(
    access.context.sql,
    access.context.entity.repoId,
    head,
    Overlaps.CHECK_NAME,
  );
}

function titleAt(access: Repo.ContextAccess, head: string): string | null {
  return checkAt(access, head)?.output.title ?? null;
}

function merge(access: Repo.ContextAccess, number: number): void {
  const row = IssuesSql.selectRow(access.context.sql, number);
  if (row === undefined) throw new Error("no pull " + String(number));
  access.context.storage.transactionSync(() => {
    IssuesOps.setState(
      access,
      acting(AGENT, "write", OWNER),
      row,
      { state: "closed", stateReason: null, mergedAs: E },
      T0 + 10,
    );
  });
}

function rowCount(access: Repo.ContextAccess): number {
  return access.context.sql
    .exec<{ n: number }>("SELECT COUNT(*) AS n FROM overlap_branches")
    .one().n;
}

describe("overlaps: the check run on pull requests", () => {
  it("names the other pull request on each, both ways; after one merges the other's says nothing overlaps", async () => {
    const calls: EngineCall[] = [];
    await withCollab(async (plain) => {
      const access = measuring(
        plain,
        {
          [B]: paths("README.md", "src/geocode.ts"),
          [C]: paths("src/geocode.ts", "src/map.ts"),
        },
        calls,
      );
      seed(access, { geo: B, map: C });
      const one = openPull(access, "geo", B);
      await compute(access, one);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.params).toHaveProperty("paths");
      const first = checkAt(access, B);
      expect(first).toMatchObject({
        name: "overlaps",
        status: "completed",
        conclusion: "neutral",
        creator: { accountId: GITHOST_ID, ownerId: null },
      });
      expect(first?.output.title).toBe(
        "No other open branch changes these files",
      );

      const two = openPull(access, "map", C);
      await compute(access, two);
      // The second hears at once; the first through one queued re-check, with no push.
      expect(titleAt(access, C)).toBe(
        `Overlaps #${String(one)} on src/geocode.ts`,
      );
      expect(checkAt(access, C)?.output.summary).toContain(
        `- #${String(one)} Work on geo: \`src/geocode.ts\``,
      );
      expect(await drainChecks(access)).toBe(2);
      expect(titleAt(access, B)).toBe(
        `Overlaps #${String(two)} on src/geocode.ts`,
      );
      // Neutral either way: it never turns a pull request's checks red.
      expect(checkAt(access, B)?.conclusion).toBe("neutral");
      expect(calls).toHaveLength(2);

      merge(access, one);
      expect(rowCount(access)).toBe(1);
      await drainChecks(access);
      expect(titleAt(access, C)).toBe(
        "No other open branch changes these files",
      );
      expect(checkAt(access, C)?.conclusion).toBe("neutral");
    });
  });

  it("a pull request closed unmerged leaves its branch's row as open work", async () => {
    await withCollab(async (plain) => {
      const access = measuring(plain, { [B]: paths("x.ts") }, []);
      seed(access, { x: B });
      const n = openPull(access, "x", B);
      await compute(access, n);
      const row = IssuesSql.selectRow(access.context.sql, n);
      if (row === undefined) throw new Error("no pull");
      access.context.storage.transactionSync(() => {
        IssuesOps.setState(
          access,
          acting(AGENT, "write", OWNER),
          row,
          { state: "closed", stateReason: null },
          T0 + 1,
        );
      });
      expect(
        access.context.sql
          .exec<{ ref: string; pull: number | null }>(
            "SELECT ref, pull FROM overlap_branches",
          )
          .toArray(),
      ).toEqual([{ ref: "refs/heads/x", pull: null }]);
    });
  });

  it("one line of work is never an overlap: a pull request into another's branch", async () => {
    await withCollab(async (plain) => {
      const access = measuring(
        plain,
        { [B]: paths("lib.ts"), [C]: paths("lib.ts") },
        [],
      );
      seed(access, { lower: B, upper: C });
      const lower = openPull(access, "lower", B);
      await compute(access, lower);
      const upper = openPull(access, "upper", C, "lower", B);
      await compute(access, upper);
      await drainChecks(access);
      expect(titleAt(access, B)).toBe(
        "No other open branch changes these files",
      );
      expect(titleAt(access, C)).toBe(
        "No other open branch changes these files",
      );
    });
  });

  it("a measure that changed nothing writes nothing: no new check run, no event", async () => {
    await withCollab(async (plain) => {
      const access = measuring(plain, { [B]: paths("a.ts") }, []);
      seed(access, { a: B });
      const n = openPull(access, "a", B);
      await compute(access, n);
      const before = checkAt(access, B);
      const events = (): number =>
        access.context.sql
          .exec<{ n: number }>(
            "SELECT COUNT(*) AS n FROM repo_events WHERE type = 'checks.completed'",
          )
          .one().n;
      const had = events();
      await compute(access, n);
      expect(checkAt(access, B)).toEqual(before);
      expect(events()).toBe(had);
    });
  });

  it("past a page of rows, the check goes on in a queued step and counts every branch", async () => {
    await withCollab(async (plain) => {
      const access = measuring(plain, { [B]: paths("hot.ts") }, []);
      seed(access, { "zz-mine": B });
      // 150 other open branches, the last of them changing the same file.
      for (let i = 0; i < 150; i++)
        access.context.sql.exec(
          "INSERT INTO overlap_branches (ref, base_ref, head_oid, paths) VALUES (?, 'main', ?, ?)",
          "refs/heads/b" + String(i).padStart(3, "0"),
          D,
          i === 149 ? "hot.ts" : "cold" + String(i) + ".ts",
        );
      const n = openPull(access, "zz-mine", B);
      await compute(access, n);
      expect(checkAt(access, B)).toBeUndefined();
      expect(await drainChecks(access)).toBe(1);
      expect(titleAt(access, B)).toBe("Overlaps b149 on hot.ts");
      expect(checkAt(access, B)?.output.summary).toContain(
        "Compared with 150 other open branches",
      );
    });
  });

  it("a head sharing no history with its base isn't measured", async () => {
    await withCollab(async (plain) => {
      const access = measuring(
        plain,
        {
          [B]: { paths: ["everything.ts"], truncated: false, unrelated: true },
        },
        [],
      );
      seed(access, { orphan: B });
      const n = openPull(access, "orphan", B);
      await compute(access, n);
      expect(titleAt(access, B)).toBe(
        "Not measured: this branch shares no history with its base",
      );
    });
  });
});

describe("overlaps: the words (pure)", () => {
  const row = (over: Partial<Overlaps.Row>): Overlaps.Row => ({
    ref: "refs/heads/mine",
    baseRef: "main",
    headOid: B,
    paths: [],
    wide: null,
    pull: 1,
    listed: [],
    pushedAt: 0,
    agentId: null,
    ownerId: null,
    ...over,
  });

  it("names at most five in the title and counts the rest", () => {
    const me = row({ paths: ["f.ts"] });
    const others = Array.from({ length: 30 }, (_, i) =>
      row({ ref: "refs/heads/o" + String(i), pull: 100 + i, paths: ["f.ts"] }),
    );
    const t = OverlapsOps.tallied(me, others, {
      found: [],
      more: 0,
      compared: 0,
    });
    expect(t.found).toHaveLength(Overlaps.LISTED);
    expect(t.more).toBe(30 - Overlaps.LISTED);
    expect(OverlapsOps.outputOf(me, t, () => null).title).toBe(
      "Overlaps #100, #101, #102, #103, #104 and 25 more on f.ts",
    );
  });
});

// ---- pushes: each branch's own row, the push line, the sweep ----

type By = { readonly accountId: number; readonly ownerId: number | null };
const agent: By = { accountId: AGENT, ownerId: OWNER };
/** Another agent, with no owner. */
const AGENT2 = 9902;
const other: By = { accountId: AGENT2, ownerId: null };

const changed = (paths: string[], reverted: string[] = []): Refs.Changed => ({
  paths: [...paths, ...reverted],
  reverted,
  oids: null,
  truncated: false,
});

/** Move branch `name` to `next` through RefsOps.apply, the one door, as a push. */
function push(
  access: Repo.ContextAccess,
  name: string,
  next: string,
  what: Refs.Changed | null,
  forced: boolean | undefined = false,
  by: By = agent,
): Refs.Command {
  const ref = "refs/heads/" + name;
  const old =
    access.context.sql
      .exec<{ oid: string }>("SELECT oid FROM refs WHERE name = ?", ref)
      .toArray()[0]?.oid ?? ZERO_OID;
  const command: Refs.Command = {
    name: ref,
    old,
    new: next,
    forced: old === ZERO_OID ? false : forced,
    changed: what,
  };
  const [result] = access.context.storage.transactionSync(() =>
    RefsOps.apply(
      access,
      [command],
      {
        act: actBy(by),
        reason: "push",
        session: null,
      },
      T0,
      true,
    ),
  );
  if (result?.ok !== true)
    throw new Error("the push was refused: " + JSON.stringify(result));
  return command;
}

function rowOf(
  access: Repo.ContextAccess,
  name: string,
): { paths: string; wide: string | null } | undefined {
  return access.context.sql
    .exec<{ paths: string; wide: string | null }>(
      "SELECT paths, wide FROM overlap_branches WHERE ref = ?",
      "refs/heads/" + name,
    )
    .toArray()[0];
}

function queuedTypes(access: Repo.ContextAccess): string[] {
  return access.context.sql
    .exec<{ type: string }>(
      "SELECT type FROM actor_queue WHERE type LIKE 'overlaps/%' ORDER BY messageId",
    )
    .toArray()
    .map((r) => r.type);
}

type Held = CodeActions["overlap-paths"]["answer"]["answers"][number];

/** `access` whose engine answers overlap-paths with each head's `held`, recording calls. */
function holding(
  access: Repo.ContextAccess,
  byHead: Record<string, Held>,
  calls: EngineCall[],
): Repo.ContextAccess {
  const engine: Engine.Port = {
    ...noEngine,
    code<T>(
      _granted: unknown,
      action: string,
      params: Engine.Params,
    ): Promise<Engine.Answer<T>> {
      calls.push({ action: action as EngineCall["action"], params });
      if (action !== "overlap-paths")
        return Promise.reject(new Error("unexpected engine call: " + action));
      const pairs = (params as { pairs: { theirs: string }[] }).pairs;
      const answer: Engine.Answer<CodeActions["overlap-paths"]["answer"]> = {
        ok: true,
        value: { answers: pairs.map((p) => byHead[p.theirs] ?? null) },
      };
      return Promise.resolve(answer as Engine.Answer<T>);
    },
  };
  return {
    ...access,
    context: { ...access.context, ports: { ...access.context.ports, engine } },
  };
}

/** Run every queued overlaps/sweep and overlaps/measure step, in order. */
async function drainSweeps(access: Repo.ContextAccess): Promise<number> {
  let ran = 0;
  for (let round = 0; round < 100; round++) {
    const row = access.context.sql
      .exec<{ messageId: number; payload: string }>(
        "SELECT messageId, payload FROM actor_queue WHERE type IN ('overlaps/sweep', 'overlaps/measure') ORDER BY messageId LIMIT 1",
      )
      .toArray()[0];
    if (row === undefined) return ran;
    access.context.sql.exec(
      "DELETE FROM actor_queue WHERE messageId = ?",
      row.messageId,
    );
    await OverlapsActor.receive(
      { context: access.context },
      JSON.parse(row.payload) as OverlapsActor.Message,
    );
    ran++;
  }
  throw new Error("the sweep didn't settle in 100 steps");
}

describe("overlaps: pushes", () => {
  it("a push rewrites only its own branch's row: a new branch's whole set, an update joined, set-back paths leaving, a deletion gone", async () => {
    await withCollab(async (access) => {
      seed(access, {});
      push(access, "feature", B, changed(["a.ts", "b.ts"]));
      expect(rowOf(access, "feature")?.paths).toBe("a.ts\nb.ts");
      // A fast-forward with a row to join to: no engine measure is queued.
      push(access, "feature", C, changed(["c.ts"], ["a.ts"]));
      expect(rowOf(access, "feature")?.paths).toBe("b.ts\nc.ts");
      expect(queuedTypes(access)).toEqual([]);
      // The default branch, the merge queue's and saved work keep no row.
      push(access, "gh-readonly-queue/main/pr-1", D, changed(["q.ts"]));
      push(access, "ended/a1/20261216T1200Z", D, changed(["e.ts"]));
      expect(rowCount(access)).toBe(1);
      push(access, "feature", ZERO_OID, null);
      expect(rowOf(access, "feature")).toBeUndefined();
    });
  });

  it("a force-push is measured whole in a queued step; a default-branch move queues the sweep", async () => {
    const calls: EngineCall[] = [];
    await withCollab(async (plain) => {
      const access = holding(
        plain,
        { [C]: { paths: ["only.ts"], truncated: false } },
        calls,
      );
      seed(access, {});
      push(access, "feature", B, changed(["a.ts", "b.ts"]));
      push(access, "feature", C, changed(["only.ts"]), true);
      expect(queuedTypes(access)).toEqual(["overlaps/measure"]);
      expect(await drainSweeps(access)).toBe(1);
      expect(calls).toHaveLength(1);
      expect(rowOf(access, "feature")?.paths).toBe("only.ts");
      push(access, "main", D, changed(["main.ts"]));
      expect(queuedTypes(access)).toEqual(["overlaps/sweep"]);
    });
  });

  it("the sweep drops a branch whose work the default branch now holds, and re-measures the rest; a pull request's branch is left to its merge/compute", async () => {
    const calls: EngineCall[] = [];
    await withCollab(async (plain) => {
      const access = holding(
        plain,
        {
          [B]: { paths: [], truncated: false },
          [C]: { paths: ["still.ts"], truncated: false },
        },
        calls,
      );
      seed(access, {});
      push(access, "landed", B, changed(["x.ts"]));
      push(access, "going", C, changed(["still.ts", "taken.ts"]));
      access.context.sql.exec(
        "INSERT INTO overlap_branches (ref, base_ref, head_oid, paths, pull, pushed_at) VALUES ('refs/heads/pr', 'main', ?, 'p.ts', 7, 1)",
        D,
      );
      push(access, "main", E, changed(["x.ts"]));
      await drainSweeps(access);
      expect(calls).toHaveLength(1);
      const asked = calls[0]?.params as
        | { pairs: { theirs: string }[] }
        | undefined;
      expect(asked?.pairs.map((p) => p.theirs)).toEqual([C, B]);
      expect(rowOf(access, "landed")).toBeUndefined();
      expect(rowOf(access, "going")?.paths).toBe("still.ts");
      expect(rowOf(access, "pr")?.paths).toBe("p.ts");
    });
  });

  it("the sweep backfills every open branch that has no row, a page at a time, at the time it last moved", async () => {
    const calls: EngineCall[] = [];
    await withCollab(async (plain) => {
      const count = Overlaps.SWEEP_PAGE + 5;
      const oid = (i: number): string => String(i).padStart(40, "0");
      const byHead: Record<string, Held> = {};
      for (let i = 1; i <= count; i++)
        byHead[oid(i)] = { paths: [`f${String(i)}.ts`], truncated: false };
      const access = holding(plain, byHead, calls);
      // Branches from before this aspect: refs with no rows.
      const branches: Record<string, string> = {};
      for (let i = 1; i <= count; i++)
        branches["b" + String(i).padStart(3, "0")] = oid(i);
      seed(access, branches);
      access.context.sql.exec(
        "INSERT INTO ref_log (ref, old, new, at, act) VALUES ('refs/heads/b001', ?, ?, 123, 0)",
        ZERO_OID,
        oid(1),
      );
      push(access, "main", E, changed(["x.ts"]));
      expect(rowCount(access)).toBe(0);
      expect(await drainSweeps(access)).toBe(2);
      expect(calls).toHaveLength(2);
      for (const c of calls)
        expect(
          (c.params as { pairs: unknown[] }).pairs.length,
        ).toBeLessThanOrEqual(Overlaps.SWEEP_PAGE);
      expect(rowCount(access)).toBe(count);
      expect(rowOf(access, "b030")?.paths).toBe("f30.ts");
      expect(
        access.context.sql
          .exec<{ at: number }>(
            "SELECT pushed_at AS at FROM overlap_branches WHERE ref = 'refs/heads/b001'",
          )
          .one().at,
      ).toBe(123);
    });
  });

  it("the push line names others' open branches on the same files, and says when older ones weren't compared", async () => {
    await withCollab(async (access) => {
      seed(access, {});
      push(access, "first", B, changed(["src/geocode.ts", "a.ts"]));
      push(access, "own", E, changed(["src/geocode.ts"]), false, other);
      const second = push(
        access,
        "second",
        C,
        changed(["src/geocode.ts"]),
        false,
        other,
      );
      const told = OverlapsOps.pushLines(
        access.context,
        [{ ...second, changed: null }],
        other,
        T0,
      );
      // Not the pusher's own other branch: they know it.
      expect(told.lines).toEqual([
        "also changing these files: first, pushed just now: src/geocode.ts",
      ]);
      expect(told.link?.path).toBe("/compare?base=main&head=first");
      // A week on with no pull request, it's no longer open work to be told of.
      expect(
        OverlapsOps.pushLines(
          access.context,
          [second],
          other,
          T0 + Overlaps.OPEN_MS + 1,
        ).lines,
      ).toEqual([]);
      fill(access, Overlaps.PAGE);
      const later = OverlapsOps.pushLines(access.context, [second], other, T0);
      expect(later.lines.at(-1)).toContain(
        "a pull request's overlaps check compares every one",
      );
    });
  });

  it("the push line covers what this push adds to a pull request's branch, before merge/compute measures it, and a refs/for proposal", async () => {
    await withCollab(async (plain) => {
      const access = measuring(plain, { [B]: paths("mine.ts") }, []);
      seed(access, { pr: B });
      await compute(access, openPull(access, "pr", B));
      push(access, "theirs", D, changed(["hot.ts"]), false, other);
      const again = push(access, "pr", C, changed(["hot.ts"]));
      const said = [
        "also changing these files: theirs, pushed just now: hot.ts",
      ];
      expect(
        OverlapsOps.pushLines(access.context, [again], agent, T0).lines,
      ).toEqual(said);
      expect(
        OverlapsOps.pushLines(
          access.context,
          [{ ...again, name: "refs/pull/99/head", old: ZERO_OID }],
          agent,
          T0,
        ).lines,
      ).toEqual(said);
    });
  });

  it("at most five lines, the rest counted", async () => {
    await withCollab(async (access) => {
      seed(access, {});
      for (let i = 0; i < 9; i++)
        push(access, "b" + String(i), B, changed(["hot.ts"]));
      const mine = push(access, "mine", C, changed(["hot.ts"]), false, other);
      const { lines, link } = OverlapsOps.pushLines(
        access.context,
        [mine],
        other,
        T0,
      );
      expect(lines).toHaveLength(4);
      expect(lines.at(-1)).toBe("also changing these files: 6 more branches");
      expect(link).not.toBeNull();
    });
  });
});

/** `n` other branches pushed after everything else, none sharing a file with it. */
function fill(access: Repo.ContextAccess, n: number): void {
  for (let i = 0; i < n; i++)
    access.context.sql.exec(
      "INSERT INTO overlap_branches (ref, base_ref, head_oid, paths, pushed_at) VALUES (?, 'main', ?, 'cold.ts', ?)",
      "refs/heads/fill" + String(i),
      D,
      T0 + 100 + i,
    );
}

describe("overlaps: asked for", () => {
  it("by path: every open branch changing it, newest first, with its pull request and who pushed it", async () => {
    await withCollab(async (plain) => {
      const access = measuring(plain, { [B]: paths("hot.ts", "a.ts") }, []);
      seed(access, {});
      push(access, "pr", B, changed(["hot.ts"]), false, other);
      // Opened by AGENT, pushed by AGENT2: whoever pushed it is who's on the file.
      const n = openPull(access, "pr", B);
      await compute(access, n);
      push(access, "plain", C, changed(["hot.ts"]));
      const page = OverlapsOps.byPath(access, "hot.ts");
      expect(page).toEqual({
        hits: [
          {
            path: "hot.ts",
            ref: "refs/heads/plain",
            pull: null,
            agentId: AGENT,
            ownerId: OWNER,
            pushedAt: T0,
          },
          {
            path: "hot.ts",
            ref: "refs/heads/pr",
            pull: n,
            agentId: AGENT2,
            ownerId: null,
            pushedAt: T0,
          },
        ],
        more: false,
        older: false,
      });
      expect(OverlapsOps.byPath(access, "cold.ts").hits).toEqual([]);
      fill(access, Overlaps.PAGE);
      expect(OverlapsOps.byPath(access, "hot.ts")).toEqual({
        hits: [],
        more: true,
        older: true,
      });
    });
  });

  it("by ref, as typed or whole, and one of its paths; a pull request's groups", async () => {
    await withCollab(async (plain) => {
      const access = measuring(plain, { [B]: paths("a.ts", "b.ts") }, []);
      seed(access, { pr: B });
      const n = openPull(access, "pr", B);
      await compute(access, n);
      push(access, "both", C, changed(["a.ts", "b.ts", "c.ts"]));
      const of = (ref: string, path: string | null): string[] =>
        OverlapsOps.byRef(access, ref, path).hits.map(
          (h) => h.ref + " " + h.path,
        );
      expect(of("pr", null)).toEqual([
        "refs/heads/both a.ts",
        "refs/heads/both b.ts",
      ]);
      expect(of("refs/heads/pr", "b.ts")).toEqual(["refs/heads/both b.ts"]);
      expect(of("pr", "c.ts")).toEqual([]);
      expect(of("nowhere", null)).toEqual([]);
      const groups = OverlapsOps.forPull(access, n);
      expect(groups.more).toBe(false);
      expect(groups.groups).toMatchObject([
        { branch: "both", pull: null, paths: ["a.ts", "b.ts"] },
      ]);
    });
  });

  it("the work a push hook hears of: a push to main hears pull requests into it; a branch, not its own line of work; never the pusher's own, nor work left behind", async () => {
    await withCollab(async (plain) => {
      const access = measuring(
        plain,
        { [C]: paths("lib.ts"), [D]: paths("lib.ts", "x.ts") },
        [],
      );
      seed(access, {});
      push(access, "base-work", B, changed(["lib.ts", "b.ts"]), false, other);
      push(access, "on-top", C, changed(["lib.ts"]));
      await compute(access, openPull(access, "on-top", C, "base-work", B));
      push(access, "into-main", D, changed(["lib.ts"]), false, other);
      await compute(access, openPull(access, "into-main", D));
      const work = (ref: string, by: By | null, refs = 20, now = T0) =>
        OverlapsOps.workOn(
          access.context,
          "refs/heads/" + ref,
          ["lib.ts", "b.ts"],
          by,
          refs,
          now,
        );
      const seen = (...a: Parameters<typeof work>): string[] =>
        work(...a).groups.map(
          (g) => `${String(g.branch)} ${g.paths.join(",")}`,
        );
      expect(seen("main", null)).toEqual([
        "base-work b.ts,lib.ts",
        "into-main lib.ts",
        "on-top lib.ts",
      ]);
      expect(seen("base-work", null)).toEqual(["into-main lib.ts"]);
      expect(seen("main", other)).toEqual(["on-top lib.ts"]);
      const one = work("main", null, 1);
      expect([one.groups.length, one.more]).toEqual([1, true]);
      expect(seen("main", null, 20, T0 + Overlaps.OPEN_MS + 1)).toEqual([
        "into-main lib.ts",
        "on-top lib.ts",
      ]);
    });
  });
});

describe("overlaps: branches open before their rows were kept", () => {
  it("a wake queues the sweep and the open pull requests' computes, once; the sweep leaves a pull request's branch to its merge/compute", async () => {
    const calls: EngineCall[] = [];
    await withCollab(async (plain) => {
      const access = holding(
        plain,
        { [C]: { paths: ["plain.ts"], truncated: false } },
        calls,
      );
      const { context } = access;
      const { sql } = context;
      const queue = (): unknown[] =>
        sql
          .exec<{ payload: string }>(
            "SELECT payload FROM actor_queue ORDER BY messageId",
          )
          .toArray()
          .map((r): unknown => JSON.parse(r.payload));
      seed(access, { pr: B, plain: C });
      const n = openPull(access, "pr", B);
      // Opening lists it under its base (MergeOps, from the route).
      MergeSql.putOpen(sql, n, "main");
      sql.exec("DELETE FROM actor_queue");
      OverlapsOps.backfill(context, T0);
      const asked = [
        { type: "overlaps/sweep", after: "" },
        { type: "overlaps/pulls", after: 0 },
      ];
      expect(queue()).toEqual(asked);
      OverlapsOps.backfill(context, T0 + 1);
      expect(queue()).toEqual(asked);
      await OverlapsActor.receive(
        { context },
        { type: "overlaps/pulls", after: 0 },
      );
      expect(queue()).toContainEqual({ type: "merge/compute", number: n });
      await drainSweeps(access);
      expect(rowOf(access, "plain")?.paths).toBe("plain.ts");
      expect(rowOf(access, "pr")).toBeUndefined();
      expect(
        (calls[0]?.params as { pairs: unknown[] } | undefined)?.pairs,
      ).toHaveLength(1);
    });
  });

  it("a backfill that can't be queued stops nothing, and the next wake tries again", async () => {
    await withCollab((access) => {
      const { context } = access;
      context.sql.exec("ALTER TABLE actor_queue RENAME TO elsewhere");
      OverlapsOps.backfill(context, T0);
      expect(OverlapsSql.backfilled(context.sql)).toBe(false);
      context.sql.exec("ALTER TABLE elsewhere RENAME TO actor_queue");
      OverlapsOps.backfill(context, T0);
      expect(OverlapsSql.backfilled(context.sql)).toBe(true);
    });
  });
});

// ---- the watch: a file every agent works by changed on the default branch ----

/** The Commit notices `accountId` was sent, as the inbox outbox holds them. */
function notices(
  access: Repo.ContextAccess,
  accountId: number,
): Inbox.Delivery[] {
  return access.context.sql
    .exec<{ event: string }>(
      "SELECT event FROM replication_out WHERE dest LIKE ? ORDER BY seq",
      "inbox:" + String(accountId) + "@%",
    )
    .toArray()
    .flatMap((r) => {
      const v = JSON.parse(r.event) as {
        type: string;
        delivery?: Inbox.Delivery;
      };
      return v.type === "inbox/delivery" &&
        v.delivery?.reason === "subscribed" &&
        v.delivery.subject.type === "Commit"
        ? [v.delivery]
        : [];
    });
}

/** Run every queued overlaps/watched step, in order. */
async function drainWatched(access: Repo.ContextAccess): Promise<number> {
  let ran = 0;
  for (let round = 0; round < 20; round++) {
    const row = access.context.sql
      .exec<{ messageId: number; payload: string }>(
        "SELECT messageId, payload FROM actor_queue WHERE type = 'overlaps/watched' ORDER BY messageId LIMIT 1",
      )
      .toArray()[0];
    if (row === undefined) return ran;
    access.context.sql.exec(
      "DELETE FROM actor_queue WHERE messageId = ?",
      row.messageId,
    );
    await OverlapsActor.receive(
      { context: access.context },
      JSON.parse(row.payload) as OverlapsActor.Message,
    );
    ran++;
  }
  throw new Error("the watch didn't settle in 20 steps");
}

/** A second agent of OWNER's, and a person. */
const AGENT3 = 9903;
const agent3: By = { accountId: AGENT3, ownerId: OWNER };
const person: By = { accountId: PERSON, ownerId: null };

describe("overlaps: the watch on the files every agent works by", () => {
  it("a change to AGENTS.md on the default branch tells each agent with open work once, never the one who changed it or a person", async () => {
    await withCollab(async (access) => {
      seed(access, {});
      push(access, "tiles", B, changed(["src/tiles.ts"]), false, agent);
      push(access, "nav", C, changed(["src/nav.ts"]), false, agent3);
      push(access, "docs", D, changed(["docs/a.md"]), false, person);
      // A change that touches none of the watched files tells no one.
      push(access, "main", B, changed(["README.md"]), false, person);
      expect(queuedTypes(access)).not.toContain("overlaps/watched");
      // AGENTS.md and CODEOWNERS, by AGENT: AGENT3 hears; AGENT, who changed them, and the person don't.
      push(
        access,
        "main",
        C,
        changed(["AGENTS.md", "CODEOWNERS", "src/x.ts"], ["CLAUDE.md"]),
        false,
        agent,
      );
      expect(await drainWatched(access)).toBe(1);
      expect(
        notices(access, AGENT3).map((d) => [
          d.subject.title,
          d.subject.url,
          d.actor?.accountId,
        ]),
      ).toEqual([
        [
          "AGENTS.md, CODEOWNERS changed on main (" + C.slice(0, 7) + ")",
          "/repos/1001/commits/" + C,
          AGENT,
        ],
      ]);
      expect(notices(access, AGENT)).toEqual([]);
      expect(notices(access, PERSON)).toEqual([]);
    });
  });

  it("tells only agents whose work is open: a pull request, or a push within a week", async () => {
    await withCollab(async (access) => {
      seed(access, {});
      push(access, "nav", C, changed(["src/nav.ts"]), false, agent3);
      // AGENT3's branch was pushed more than a week before the change.
      access.context.sql.exec(
        "UPDATE overlap_branches SET pushed_at = ? WHERE ref = 'refs/heads/nav'",
        T0 - Overlaps.OPEN_MS - 1,
      );
      push(access, "main", B, changed(["CLAUDE.md"]), false, person);
      await drainWatched(access);
      expect(notices(access, AGENT3)).toEqual([]);
    });
  });

  it("a merged pull request that changed AGENTS.md tells them too, and one merged into another branch doesn't", async () => {
    const calls: EngineCall[] = [];
    await withCollab(async (plain) => {
      const access = measuring(
        plain,
        { [B]: paths("AGENTS.md", "src/a.ts"), [D]: paths("CLAUDE.md") },
        calls,
      );
      seed(access, { guide: B, "onto-nav": D });
      push(access, "nav", C, changed(["src/nav.ts"]), false, agent3);
      const guide = openPull(access, "guide", B);
      const onto = openPull(access, "onto-nav", D, "nav", C);
      await compute(access, guide);
      await compute(access, onto);
      const recordMerged = (number: number, oid: string): void =>
        access.context.storage.transactionSync(() =>
          PullsOps.recordMerged(
            access,
            acting(AGENT, "write", OWNER),
            number,
            { at: T0 + 2, by: person, oid, method: "merge" },
            null,
          ),
        );
      recordMerged(onto, E);
      await drainWatched(access);
      expect(notices(access, AGENT3)).toEqual([]);
      recordMerged(guide, E);
      await drainWatched(access);
      expect(
        notices(access, AGENT3).map((n) => [
          n.subject.title,
          n.actor?.accountId,
        ]),
      ).toEqual([["AGENTS.md changed on main (eeeeeee)", PERSON]]);
    });
  });
});

// ---- the feed: a push that newly overlaps others' open work ----

/** The overlap.found rows the feed holds, oldest first. */
function found(access: Repo.ContextAccess): Record<string, unknown>[] {
  return access.context.sql
    .exec<{ payload: string }>(
      "SELECT payload FROM repo_events WHERE type = 'overlap.found' ORDER BY seq",
    )
    .toArray()
    .map((r) => JSON.parse(r.payload) as Record<string, unknown>);
}

describe("overlaps: the feed's row", () => {
  it("records one row for a push that newly overlaps others' open work, naming the newest and how many more, and none for a push that goes on overlapping", async () => {
    await withCollab(async (access) => {
      seed(access, {});
      push(access, "tiles", B, changed(["src/map.ts"]), false, agent3);
      push(
        access,
        "nav",
        C,
        changed(["src/map.ts", "src/nav.ts"]),
        false,
        person,
      );
      // A person's push that begins to share src/map.ts with AGENT3's tiles: its row.
      expect(found(access).map((f) => [f.ref, f.otherRef, f.more])).toEqual([
        ["refs/heads/nav", "refs/heads/tiles", 0],
      ]);
      // AGENT's new branch shares src/map.ts with both: one row, naming the newer (nav), and 1 more.
      push(
        access,
        "geo",
        D,
        changed(["src/map.ts", "src/geo.ts"]),
        false,
        agent,
      );
      expect(found(access).slice(1)).toEqual([
        {
          ref: "refs/heads/geo",
          otherRef: "refs/heads/nav",
          paths: ["src/map.ts"],
          pathsTotal: 1,
          pull: null,
          otherPull: null,
          other: { agentId: PERSON, ownerId: null },
          more: 1,
        },
      ]);
      // Again on the same files, and on a file no one else changes: nothing new.
      push(
        access,
        "geo",
        E,
        changed(["src/map.ts", "src/only.ts"]),
        false,
        agent,
      );
      expect(found(access)).toHaveLength(2);
      // AGENT's own branch is AGENT's own work: a push overlapping only it records nothing.
      push(access, "geo-2", B, changed(["src/geo.ts"]), false, agent);
      expect(found(access)).toHaveLength(2);
    });
  });
});
