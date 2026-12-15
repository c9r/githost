// Overlap at a mirror's scale: about 500 branches, all one identity's, on the same paths (the
// dogfood's program repository). A push's lookup and the alarm's index step read a bounded number
// of rows however many branches share the pushed paths, and a lookup that fails never fails the
// push (overlap/store.ts LOOKUP_SCAN, STEP_READS).
import { constructed } from "./construct";
import { env, runInDurableObject } from "cloudflare:test";
import type { SqlStorage } from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import { repoStub } from "../src/env";
import {
  LOOKUP_SCAN,
  OVERLAP_PATHS,
  STEP_READS,
  lookup,
  record,
  step,
} from "../src/overlap/store";

const BRANCHES = 500;
const PATHS = 50;

/** `sql`, with every cursor it hands out kept, so a test sums what SQLite read for them. */
function metered(sql: SqlStorage): {
  sql: SqlStorage;
  reads(): number;
} {
  const cursors: { readonly rowsRead: number }[] = [];
  const wrapped = new Proxy(sql, {
    get(target, key): unknown {
      const value: unknown = Reflect.get(target, key);
      if (key !== "exec") return value;
      return (query: string, ...bindings: unknown[]) => {
        const cursor = target.exec(query, ...bindings);
        cursors.push(cursor);
        return cursor;
      };
    },
  });
  return {
    sql: wrapped,
    reads: () => cursors.reduce((n, c) => n + c.rowsRead, 0),
  };
}

/** BRANCHES branches, each changing the same PATHS paths, all pushed by the mirror. */
function seed(sql: SqlStorage): string[] {
  const paths = Array.from({ length: PATHS }, (_, j) => `notes/${j}.md`);
  for (let i = 0; i < BRANCHES; i++) {
    const ref = `refs/heads/mirror/b${i}`;
    sql.exec(
      "INSERT OR REPLACE INTO refs (name, oid) VALUES (?, ?)",
      ref,
      "1".repeat(40),
    );
    for (const path of paths)
      sql.exec(
        "INSERT INTO branch_paths (ref, path, author, agent, agent_kind, pr, last_push_at) VALUES (?, ?, 'mirror', 'mirror', 'agent', NULL, ?)",
        ref,
        path,
        i,
      );
  }
  return paths;
}

describe("overlap with 500 branches on the same paths", () => {
  it("a push's lookup reads at most LOOKUP_SCAN index rows, not paths × branches", async () => {
    await runInDurableObject(
      await constructed(repoStub(env, "scale/lookup")),
      (_i, state) => {
        const paths = seed(state.storage.sql);
        const m = metered(state.storage.sql);
        // The mirror's own push: every row is its own, so the old query read all 25,000.
        expect(lookup(m.sql, "refs/heads/mirror/new", paths, "mirror")).toBe(
          undefined,
        );
        expect(m.reads()).toBeLessThanOrEqual(LOOKUP_SCAN + 2 * PATHS + 100);
        // Someone else's push still hears of the mirror's branches, within the same reads.
        const other = metered(state.storage.sql);
        const o = lookup(other.sql, "refs/heads/ana/fix", paths, "ana");
        expect(o?.refs).toBeGreaterThan(0);
        expect(other.reads()).toBeLessThanOrEqual(
          LOOKUP_SCAN + 2 * PATHS + 100,
        );
        // An empty push to a fresh ref reads nothing.
        const empty = metered(state.storage.sql);
        expect(lookup(empty.sql, "refs/heads/fresh", [], "mirror")).toBe(
          undefined,
        );
        expect(empty.reads()).toBe(0);
      },
    );
  });

  it("a lookup that fails leaves the push to go on without it", async () => {
    await runInDurableObject(
      await constructed(repoStub(env, "scale/broken")),
      (_i, state) => {
        const broken = new Proxy(state.storage.sql, {
          get(target, key): unknown {
            const value: unknown = Reflect.get(target, key);
            if (key !== "exec") return value;
            return () => {
              throw new Error("SQLITE_ERROR: no such table: branch_paths");
            };
          },
        });
        expect(lookup(broken, "refs/heads/x", ["a.md"], "mirror")).toBe(
          undefined,
        );
      },
    );
  });

  it("each index step reads about STEP_READS rows, and the backlog drains over steps", async () => {
    await runInDurableObject(
      await constructed(repoStub(env, "scale/step")),
      (_i, state) => {
        const sql = state.storage.sql;
        const paths = seed(sql);
        // A mirror sync: 21 new branches (the engine's most per push) on the same paths.
        for (let k = 0; k < 21; k++) {
          const ref = `refs/heads/mirror/sync${k}`;
          sql.exec(
            "INSERT OR REPLACE INTO refs (name, oid) VALUES (?, ?)",
            ref,
            "2".repeat(40),
          );
          record(
            sql,
            { name: "mirror", kind: "agent" },
            ref,
            "0".repeat(40),
            "2".repeat(40),
            { paths: paths.slice(0, OVERLAP_PATHS) },
            false,
            1_000,
          );
        }
        let steps = 0;
        for (;;) {
          const m = metered(sql);
          const next = step(m.sql, () => undefined, "scale/step", 2_000);
          steps++;
          // A step stops near STEP_READS: past it by at most one announced ref's join and the
          // checks around it.
          expect(m.reads()).toBeLessThanOrEqual(STEP_READS + 5_000);
          if (next === undefined) break;
          expect(steps).toBeLessThan(50);
        }
        expect(
          sql.exec("SELECT COUNT(*) AS n FROM branch_paths_pending").one().n,
        ).toBe(0);
        expect(steps).toBeGreaterThan(1);
      },
    );
  });
});
