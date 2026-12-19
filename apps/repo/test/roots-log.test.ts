// Reclaim's roots log (step 2b, projects/platform/notebooks/pack-upkeep.md in the program repository):
// each table a root query reads logs its changes by trigger into pack_roots_changed, and reclaim folds
// the log into pack_roots rather than reading every root. A table whose triggers went missing would
// leave its roots out of what the engine walks from, and their objects would be collected. So:
//
// - every table the root queries and the visible queries read has its three triggers, at the latest
//   schema; a migration that rebuilds a root table (create, copy, drop, rename: the triggers go with
//   the old table) and doesn't make them again fails here;
// - after writes of every kind to the root tables, the fold agrees with the root queries, row for
//   row, visible flag and all.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { DurableObjectStub, SqlStorage } from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import * as PacksSql from "../src/packs/packs-sql.ts";
import * as ReclaimOps from "../src/packs/reclaim-ops.ts";
import { visibleQueries } from "../src/packs/readable-ops.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Repo from "../src/repo/repo.ts";
import { noEngine } from "./fixtures/engine-fake.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";

function stub(repoId: number): DurableObjectStub<RepoDomain> {
  return env.RepoDomain.getByName(
    "r" + String(repoId),
  ) as DurableObjectStub<RepoDomain>;
}

async function inRepo<T>(
  repoId: number,
  fn: (context: Repo.Context) => T | Promise<T>,
): Promise<T> {
  return runInDurableObject(stub(repoId), async (instance: RepoDomain) => {
    const context = instance.initContext();
    if (context === undefined) throw new Error("not constructed");
    return fn(context);
  });
}

const oid = (n: number): string => n.toString(16).padStart(40, "0");

async function repository(repoId: number): Promise<void> {
  await runInDurableObject(stub(repoId), (instance: RepoDomain) => {
    instance.ports = {
      ...instance.portsOf(),
      engine: {
        ...noEngine,
        async putRoots(_granted, _key, roots) {
          await new Response(roots).arrayBuffer();
        },
      },
    };
  });
  const construct = await testSeal({
    iss: "repo",
    key: TEST_KEYS.repoPrivate,
    sub: { kind: "service", purpose: "construct", anonymous: true },
  });
  const made = await stub(repoId).fetch("https://repo/", {
    method: "POST",
    headers: {
      authorization: "Bearer " + construct,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      repoId,
      ownerId: 11,
      tenantId: 11,
      name: "roots" + String(repoId),
      visibility: "public",
    }),
  });
  expect(made.status).toBe(201);
}

/** The tables `queries` read: each query's FROM, and every one it joins. */
const tablesOf = (queries: readonly string[]): string[] =>
  [
    ...new Set(
      queries.flatMap((q) => {
        const tables = [...q.matchAll(/\b(?:FROM|JOIN)\s+(\w+)/gi)].map(
          (m) => m[1] ?? "",
        );
        if (tables.length === 0) throw new Error(`no table in ${q}`);
        return tables;
      }),
    ),
  ].sort();

/** The root tables' triggers that aren't there. */
function missingTriggers(sql: SqlStorage, repoId: number): string[] {
  const have = new Set(
    sql
      .exec<{
        name: string;
      }>("SELECT name FROM sqlite_schema WHERE type = 'trigger'")
      .toArray()
      .map((r) => r.name),
  );
  return tablesOf([...ReclaimOps.ROOT_QUERIES, ...visibleQueries(repoId)])
    .flatMap((t) => [`${t}_roots_in`, `${t}_roots_out`, `${t}_roots_moved`])
    .filter((name) => !have.has(name));
}

/** Every root the queries find, with whether a visible query finds it, sorted. */
function rootsNow(sql: SqlStorage, repoId: number): [string, boolean][] {
  const select = (queries: readonly string[]): Set<string> =>
    new Set(
      queries.flatMap((q) =>
        sql
          .exec<{ oid: string }>(`SELECT oid FROM (${q})`)
          .toArray()
          .map((r) => r.oid),
      ),
    );
  const shown = select(visibleQueries(repoId));
  return [...select(ReclaimOps.ROOT_QUERIES)]
    .sort()
    .map((o): [string, boolean] => [o, shown.has(o)]);
}

/** What the fold holds as live roots, with their visible flags, sorted. */
const folded = (sql: SqlStorage): [string, boolean][] =>
  sql
    .exec<{
      oid: string;
      visible: number;
    }>("SELECT oid, visible FROM pack_roots WHERE live = 1 ORDER BY oid")
    .toArray()
    .map((r): [string, boolean] => [r.oid, r.visible === 1]);

/** The log's length, and whether the list of roots is exactly what the queries find. */
const logged = (sql: SqlStorage): number =>
  sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM pack_roots_changed").one()
    .n;

/** The list brought up to date, in as many steps as it takes: until then the log explains the rest. */
async function synced(context: Repo.Context): Promise<void> {
  while (!(await ReclaimOps.copyRoots(context)).done);
}

describe("reclaim's roots log", () => {
  it("reads the tables a query joins, not only the one it's from", () => {
    expect(
      tablesOf(["SELECT a.rowid AS k, a.oid FROM a JOIN b ON b.n = a.n"]),
    ).toEqual(["a", "b"]);
  });

  it("has its triggers on every table a root query reads, and misses them once a migration rebuilds one", async () => {
    await repository(9811);
    await inRepo(9811, (c) => {
      expect(
        tablesOf([...ReclaimOps.ROOT_QUERIES, ...visibleQueries(9811)]),
      ).toEqual(
        expect.arrayContaining([
          "refs",
          "kept_tips",
          "commit_removals",
          "pulls",
          "fork_pull_heads",
        ]),
      );
      expect(missingTriggers(c.sql, 9811)).toEqual([]);
      // As a migration rebuilds a table to change a column: SQLite drops the old table's triggers.
      c.storage.transactionSync(() => {
        c.sql.exec("CREATE TABLE refs_rebuilt AS SELECT * FROM refs");
        c.sql.exec("DROP TABLE refs");
        c.sql.exec("ALTER TABLE refs_rebuilt RENAME TO refs");
      });
      expect(missingTriggers(c.sql, 9811)).toEqual([
        "refs_roots_in",
        "refs_roots_out",
        "refs_roots_moved",
      ]);
    });
  });

  it("folds into exactly the roots the queries find, after writes of every kind", async () => {
    await repository(9812);
    const sync = (): Promise<void> =>
      inRepo(9812, async (c) => {
        await ReclaimOps.copyRoots(c);
        expect(folded(c.sql)).toEqual(rootsNow(c.sql, 9812));
        expect(
          c.sql
            .exec<{ n: number }>("SELECT COUNT(*) AS n FROM pack_roots_changed")
            .one().n,
          "the log folded away",
        ).toBe(0);
      });
    await inRepo(9812, (c) => {
      c.storage.transactionSync(() => {
        for (let i = 1; i <= 6; i++)
          c.sql.exec(
            "INSERT INTO refs (name, oid, peeled) VALUES (?, ?, NULL)",
            `refs/heads/b${String(i)}`,
            oid(i),
          );
        c.sql.exec(
          "INSERT INTO refs (name, oid, peeled) VALUES ('refs/tags/t', ?, ?)",
          oid(20),
          oid(21),
        );
        c.sql.exec(
          "INSERT INTO kept_tips (ref, oid, peeled, at) VALUES ('refs/heads/b1', ?, NULL, 1)",
          oid(30),
        );
        c.sql.exec(
          "INSERT INTO commit_removals (commit_oid, state, asked_by_id, asked_at) VALUES (?, 'confirmed', 11, 1)",
          oid(40),
        );
        c.sql.exec(
          "INSERT INTO made_objects (oid, kind, at, objects, bytes) VALUES (?, 'commit', 1, 1, 1)",
          oid(50),
        );
        // A pull from a fork whose head is stored here, and one whose copy hasn't ended.
        c.sql.exec(
          "INSERT INTO fork_pull_heads (number, held_oid) VALUES (1, ?), (2, NULL)",
          oid(60),
        );
      });
    });
    await sync();
    await inRepo(9812, (c) => {
      c.storage.transactionSync(() => {
        // A ref moved, to a root another ref has too, then its old value nowhere.
        c.sql.exec(
          "UPDATE refs SET oid = ? WHERE name = 'refs/heads/b1'",
          oid(2),
        );
        // A ref moved to a review ref: still a root, no longer one a clone may reach.
        c.sql.exec(
          "UPDATE refs SET name = 'refs/reviews/b3' WHERE name = 'refs/heads/b3'",
        );
        // A tag re-peeled, and one deleted.
        c.sql.exec(
          "UPDATE refs SET peeled = ? WHERE name = 'refs/tags/t'",
          oid(22),
        );
        c.sql.exec("DELETE FROM refs WHERE name = 'refs/heads/b4'");
        // A kept tip that's also a ref's: the ref's going leaves it a root, but not a visible one.
        c.sql.exec(
          "INSERT INTO kept_tips (ref, oid, peeled, at) VALUES ('refs/heads/b5', ?, NULL, 2)",
          oid(5),
        );
        c.sql.exec("DELETE FROM refs WHERE name = 'refs/heads/b5'");
        // A removal settled, a made object forgotten.
        c.sql.exec("DELETE FROM commit_removals");
        c.sql.exec("DELETE FROM made_objects");
        // One fork head moved on, and the other's copy ended.
        c.sql.exec(
          "UPDATE fork_pull_heads SET held_oid = ? WHERE number = 1",
          oid(61),
        );
        c.sql.exec(
          "UPDATE fork_pull_heads SET held_oid = ? WHERE number = 2",
          oid(62),
        );
      });
    });
    await sync();
    await inRepo(9812, (c) => {
      c.storage.transactionSync(() => {
        // Back again: a ref to a value that was a root once, and a kept tip expiring.
        c.sql.exec(
          "INSERT INTO refs (name, oid, peeled) VALUES ('refs/heads/b4', ?, NULL)",
          oid(4),
        );
        c.sql.exec("DELETE FROM kept_tips WHERE oid = ?", oid(30));
        // An update that changes nothing a root query reads logs nothing.
        c.sql.exec("UPDATE refs SET oid = oid WHERE name = 'refs/heads/b6'");
        // A removal let go of a fork's pull.
        c.sql.exec("DELETE FROM fork_pull_heads WHERE number = 1");
      });
    });
    await sync();
  });

  it("seeds a repository that predates the log a bounded step at a time, with roots moving between steps", async () => {
    const ROOTS = 20_000;
    await repository(9813);
    await inRepo(9813, (c) => {
      c.storage.transactionSync(() => {
        c.sql.exec(
          `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
           INSERT INTO refs (name, oid, peeled)
           SELECT 'refs/heads/b' || i, substr('0000000000000000000000000000000000000000' || printf('%x', i), -40), NULL FROM n`,
          ROOTS,
        );
        // As a deploy finds it: the roots are there, and the log never saw them.
        c.sql.exec("DELETE FROM pack_roots_changed");
      });
    });
    const steps: { roots: number; read: number; written: number }[] = [];
    for (let done = false; !done;) {
      done = await inRepo(9813, async (c) => {
        const before = folded(c.sql).length;
        const cursors: { rowsRead: number; rowsWritten: number }[] = [];
        const sql = new Proxy(c.sql, {
          get: (target, key, receiver) =>
            key === "exec"
              ? (query: string, ...bindings: unknown[]) => {
                  const cursor = target.exec(query, ...bindings);
                  cursors.push(cursor);
                  return cursor;
                }
              : (Reflect.get(target, key, receiver) as unknown),
        });
        const copied = await ReclaimOps.copyRoots({ ...c, sql });
        steps.push({
          roots: folded(c.sql).length - before,
          read: cursors.reduce((n, r) => n + r.rowsRead, 0),
          written: cursors.reduce((n, r) => n + r.rowsWritten, 0),
        });
        if (copied.done) return true;
        if (steps.length === 2)
          // One the seed has passed moves, one it has passed goes, and one it hasn't reached goes.
          c.storage.transactionSync(() => {
            c.sql.exec(
              "UPDATE refs SET oid = ? WHERE name = 'refs/heads/b1'",
              "f".repeat(40),
            );
            c.sql.exec("DELETE FROM refs WHERE name = 'refs/heads/b2'");
            c.sql.exec(
              "DELETE FROM refs WHERE name = ?",
              `refs/heads/b${String(ROOTS - 1)}`,
            );
          });
        return false;
      });
    }
    console.log(`ROOTS-SEED ${JSON.stringify({ roots: ROOTS, steps })}`);
    expect(steps.length).toBeGreaterThan(4);
    // Every step writes a bounded page, the base's settling too. The step that stores the base also
    // reads every root once, for the one R2 object.
    for (const step of steps) {
      expect(step.roots).toBeLessThanOrEqual(4_096);
      expect(step.written).toBeLessThan(5 * 4_096);
    }
    for (const step of steps.filter((s) => s.read <= ROOTS))
      expect(step.read).toBeLessThan(8 * 4_096);
    await inRepo(9813, (c) => {
      expect(folded(c.sql)).toEqual(rootsNow(c.sql, 9813));
      expect(PacksSql.settlingRoots(c.sql)).toBe(false);
      expect(PacksSql.countRootsDelta(c.sql)).toBe(0);
    });
  });

  it("takes a root as moved for a job started before the log was there", async () => {
    await repository(9814);
    await inRepo(9814, async (c) => {
      // A push between such a job's start and the deploy was never logged.
      expect(PacksSql.selectRootsBase(c.sql)).toBe(undefined);
      expect(ReclaimOps.rootsChanged(c.sql, 9814)).toBe(true);
      await ReclaimOps.copyRoots(c);
      expect(ReclaimOps.rootsChanged(c.sql, 9814)).toBe(false);
    });
  });

  it("seeds again once a deploy changes the root queries, and takes every root as moved until then", async () => {
    await repository(9815);
    await inRepo(9815, async (c) => {
      c.storage.transactionSync(() => {
        for (let i = 1; i <= 600; i++)
          c.sql.exec(
            "INSERT INTO refs (name, oid, peeled) VALUES (?, ?, NULL)",
            `refs/heads/b${String(i)}`,
            oid(i),
          );
      });
      await ReclaimOps.copyRoots(c);
      expect(ReclaimOps.rootsChanged(c.sql, 9815)).toBe(false);
      // As a deploy that added a query finds it: the list was seeded by others, so it lacks a root
      // no trigger logged, and has one that no query counts any more.
      c.storage.transactionSync(() => {
        c.sql.exec("UPDATE pack_roots_base SET queries = 'the ones before'");
        c.sql.exec("DELETE FROM pack_roots WHERE oid = ?", oid(7));
        c.sql.exec(
          "INSERT INTO pack_roots (oid, visible, live, base) VALUES (?, 1, 1, 1)",
          oid(9_999),
        );
      });
      expect(ReclaimOps.rootsChanged(c.sql, 9815)).toBe(true);
      await ReclaimOps.copyRoots(c);
      expect(folded(c.sql)).toEqual(rootsNow(c.sql, 9815));
      expect(ReclaimOps.rootsChanged(c.sql, 9815)).toBe(false);
      expect(PacksSql.countRootsDelta(c.sql)).toBe(0);
    });
  });

  it("finds what the list has wrong, and nothing in a root that only moved", async () => {
    await repository(9816);
    await inRepo(9816, async (c) => {
      const ROOTS = 5_000;
      c.storage.transactionSync(() => {
        for (let i = 1; i <= ROOTS; i++)
          c.sql.exec(
            "INSERT INTO refs (name, oid, peeled) VALUES (?, ?, NULL)",
            `refs/heads/b${String(i)}`,
            oid(i),
          );
      });
      await synced(c);
      expect(await ReclaimOps.wrongRoots(c)).toEqual([]);
      // Moved, made and gone since: the log says so.
      c.storage.transactionSync(() => {
        c.sql.exec(
          "UPDATE refs SET oid = ? WHERE name = 'refs/heads/b3'",
          oid(ROOTS + 1),
        );
        c.sql.exec("DELETE FROM refs WHERE name = 'refs/heads/b4'");
        c.sql.exec(
          "UPDATE refs SET name = 'refs/reviews/b5' WHERE name = 'refs/heads/b5'",
        );
      });
      expect(await ReclaimOps.wrongRoots(c)).toEqual([]);
      await synced(c);
      // A root missing, on the last page; one that's no root; and one on the wrong side.
      const set = (query: string, o: string): void => {
        c.sql.exec(query, o);
      };
      set("DELETE FROM pack_roots WHERE oid = ?", oid(ROOTS - 1));
      expect(await ReclaimOps.wrongRoots(c)).toEqual([oid(ROOTS - 1)]);
      set(
        "INSERT INTO pack_roots (oid, visible, live, base) VALUES (?, 1, 1, 1)",
        oid(ROOTS - 1),
      );
      expect(await ReclaimOps.wrongRoots(c)).toEqual([]);
      set(
        "INSERT INTO pack_roots (oid, visible, live, base) VALUES (?, 1, 1, 1)",
        oid(ROOTS + 9),
      );
      expect(await ReclaimOps.wrongRoots(c)).toEqual([oid(ROOTS + 9)]);
      set("DELETE FROM pack_roots WHERE oid = ?", oid(ROOTS + 9));
      set("UPDATE pack_roots SET visible = 0 WHERE oid = ?", oid(8));
      expect(await ReclaimOps.wrongRoots(c)).toEqual([oid(8)]);
    });
  });

  it("reads each root a few times to compare them, however many there are", async () => {
    const reads: number[] = [];
    for (const [repoId, roots] of [
      [9817, 5_000],
      [9818, 20_000],
    ] as const) {
      await repository(repoId);
      await inRepo(repoId, async (c) => {
        c.storage.transactionSync(() => {
          const n =
            "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)";
          const id = (from: number): string =>
            `substr('0000000000000000000000000000000000000000' || printf('%x', i * 7 + ${String(from)}), -40)`;
          c.sql.exec(
            `${n} INSERT INTO refs (name, oid, peeled) SELECT 'refs/heads/b' || i, ${id(0)}, NULL FROM n`,
            roots / 4,
          );
          c.sql.exec(
            `${n} INSERT INTO kept_tips (ref, oid, peeled, at) SELECT 'refs/heads/b' || i, ${id(1_000_000)}, NULL, 1 FROM n`,
            roots / 4,
          );
          c.sql.exec(
            `${n} INSERT INTO pulls (number, head_ref, head_oid, head_repo_id, base_ref, base_oid, merged_oid, act) SELECT i, 'b' || i, ${id(2_000_000)}, ${String(repoId)}, 'main', ${id(0)}, ${id(3_000_000)}, 0 FROM n`,
            roots / 4,
          );
        });
        await synced(c);
        const cursors: { rowsRead: number }[] = [];
        const sql = new Proxy(c.sql, {
          get: (target, key, receiver) =>
            key === "exec"
              ? (query: string, ...bindings: unknown[]) => {
                  const cursor = target.exec(query, ...bindings);
                  cursors.push(cursor);
                  return cursor;
                }
              : (Reflect.get(target, key, receiver) as unknown),
        });
        expect(await ReclaimOps.wrongRoots({ ...c, sql })).toEqual([]);
        reads.push(cursors.reduce((n, r) => n + r.rowsRead, 0) / roots);
      });
    }
    console.log(`ROOTS-COMPARE rows read a root: ${JSON.stringify(reads)}`);
    const [few = 0, many = Infinity] = reads;
    expect(few).toBeLessThan(6);
    // No query reads its whole table for each page: that would grow with the pages.
    expect(many).toBeLessThan(few * 1.1);
  });

  it("folds a long log though nothing is due a reclaim", async () => {
    await repository(9819);
    await inRepo(9819, async (c) => {
      const move = (times: number): void => {
        c.storage.transactionSync(() => {
          for (let i = 0; i < times; i++)
            c.sql.exec(
              "INSERT INTO refs (name, oid, peeled) VALUES ('refs/heads/b', ?, NULL) ON CONFLICT (name) DO UPDATE SET oid = excluded.oid",
              oid(i + 1),
            );
        });
      };
      // Never seeded: the first seed reads every root itself.
      move(3_000);
      const before = logged(c.sql);
      expect(before).toBeGreaterThan(4_096);
      await ReclaimOps.foldLong(c);
      expect(logged(c.sql)).toBeLessThanOrEqual(4_096);
      await ReclaimOps.copyRoots(c);
      expect(folded(c.sql)).toEqual(rootsNow(c.sql, 9819));
      move(3_000);
      await ReclaimOps.foldLong(c);
      expect(logged(c.sql)).toBeLessThanOrEqual(4_096);
      await ReclaimOps.copyRoots(c);
      expect(folded(c.sql)).toEqual(rootsNow(c.sql, 9819));
    });
  });
});
