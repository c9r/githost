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
import * as IssuesOps from "../src/issues/issues-ops.ts";
import * as IssuesSql from "../src/issues/issues-sql.ts";
import * as MergeActor from "../src/merge/merge-actor.ts";
import * as Overlaps from "../src/overlaps/overlaps.ts";
import * as OverlapsActor from "../src/overlaps/overlaps-actor.ts";
import * as OverlapsOps from "../src/overlaps/overlaps-ops.ts";
import * as PullsOps from "../src/pulls/pulls-ops.ts";
import type * as Repo from "../src/repo/repo.ts";
import {
  AGENT,
  OWNER,
  T0,
  acting,
  withCollab,
} from "./fixtures/collab-world.ts";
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
