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

/** The tables `queries` read: each query's FROM. */
const tablesOf = (queries: readonly string[]): string[] =>
  [
    ...new Set(
      queries.map((q) => {
        const table = /\bFROM\s+(\w+)/.exec(q)?.[1];
        if (table === undefined) throw new Error(`no table in ${q}`);
        return table;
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

describe("reclaim's roots log", () => {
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
      expect(PacksSql.selectRootsChanged(c.sql, ReclaimOps.ROOT_QUERIES)).toBe(
        true,
      );
      await ReclaimOps.copyRoots(c);
      expect(PacksSql.selectRootsChanged(c.sql, ReclaimOps.ROOT_QUERIES)).toBe(
        false,
      );
    });
  });
});
