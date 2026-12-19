// The forks aspect's migrations bring every Repo's forks table to one shape: forks.made_by is there
// after them whether the Repo's 4 added it or not.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { DurableObjectState } from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import { applyAspectMigrations, recordMigration } from "@githost/lib/migrate";
import * as ForksSql from "../src/forks/forks-sql.ts";

const forks = ForksSql.migrations.filter((m) => m.aspect === "forks");

/** Run `fn` on the storage of a Repo nobody constructed (`name`): empty, nothing applied. */
const onFresh = <T>(
  name: string,
  fn: (state: DurableObjectState) => T,
): Promise<T> =>
  runInDurableObject(
    env.RepoDomain.getByName(name),
    (_: unknown, state: DurableObjectState) => fn(state),
  );

const columns = (state: DurableObjectState): string[] =>
  state.storage.sql
    .exec<{ name: string }>("SELECT name FROM pragma_table_info('forks')")
    .toArray()
    .map((r) => r.name);

describe("forks migrations", () => {
  it("leave made_by as it is where 4 added it", async () => {
    const cols = await onFresh("forks-shape-with", (state) => {
      applyAspectMigrations(state.storage, forks);
      return columns(state);
    });
    expect(cols.filter((c) => c === "made_by")).toEqual(["made_by"]);
  });

  it("add made_by where 4 was recorded without it", async () => {
    const [before, after] = await onFresh("forks-shape-without", (state) => {
      // 1–3 applied, 4 and 5 recorded as done without their SQL: a table without made_by.
      applyAspectMigrations(
        state.storage,
        forks.filter((m) => m.version <= 3),
      );
      for (const m of forks.filter((m) => m.version === 4 || m.version === 5))
        recordMigration(state.storage.sql, m);
      const was = columns(state);
      applyAspectMigrations(state.storage, forks);
      return [was, columns(state)];
    });
    expect(before).not.toContain("made_by");
    expect(after).toContain("made_by");
  });

  it("leave a table with a column they don't name working", async () => {
    const network = await onFresh("forks-shape-extra", (state) => {
      const sql = state.storage.sql;
      applyAspectMigrations(
        state.storage,
        forks.filter((m) => m.version <= 3),
      );
      sql.exec(
        "ALTER TABLE fork_network ADD COLUMN extra INTEGER NOT NULL DEFAULT 0",
      );
      applyAspectMigrations(state.storage, forks);
      return ForksSql.setNetwork(sql, 7);
    });
    expect(network).toBe(7);
  });
});
