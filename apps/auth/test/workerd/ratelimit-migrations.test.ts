// The ratelimit aspect's migrations on each storage githost.ai's Accounts hold (migrations/ratelimit/):
// 0001 and 0002 as shipped, or the edited 0001 that 17c83c01a0 ran for about an hour on 2026-12-17
// (RateCap only, no 0002). 0003 must leave every one of them with RateCap and none of the tables
// whose rows moved into memory.
import { env, runInDurableObject } from "cloudflare:test";
import type {
  DurableObjectStorage,
  SqlStorage,
} from "@cloudflare/workers-types";
import { applyAspectMigrations } from "@githost/lib/migrate";
import { describe, expect, it } from "vitest";
import * as RateLimitSql from "../../src/ratelimit/ratelimit-sql.ts";

const GONE = ["RateBucket", "RateWrite", "RateLease"];

/** The aspect's tables and index, and its recorded versions, on `sql`. */
function schema(sql: SqlStorage): { names: string[]; versions: number[] } {
  return {
    names: sql
      .exec<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE name LIKE 'Rate%' ORDER BY name",
      )
      .toArray()
      .map((r) => r.name),
    versions: sql
      .exec<{ version: number }>(
        "SELECT version FROM _migrations WHERE aspect = 'ratelimit' ORDER BY version",
      )
      .toArray()
      .map((r) => r.version),
  };
}

/** `fn` on a storage of its own: an Account name nobody constructed, so nothing has migrated it. */
const onFresh = (name: string, fn: (storage: DurableObjectStorage) => void) =>
  runInDurableObject(env.AccountDomain.getByName(name), (_i, state) =>
    fn(state.storage),
  );

describe("ratelimit migrations", () => {
  it("drop the moved tables from an Account that applied 0001 and 0002 as shipped", async () => {
    await onFresh("ratelimit-migrations-shipped", (storage) => {
      applyAspectMigrations(storage, RateLimitSql.migrations.slice(0, 2));
      expect(schema(storage.sql).names).toEqual(expect.arrayContaining(GONE));
      applyAspectMigrations(storage, RateLimitSql.migrations);
      const after = schema(storage.sql);
      expect(after.versions).toEqual([1, 2, 3]);
      expect(after.names).toContain("RateCap");
      for (const t of [...GONE, "RateWriteAt"])
        expect(after.names).not.toContain(t);
    });
  });

  it("bring an Account made on the edited 0001 (RateCap only, no 0002) to the same schema", async () => {
    await onFresh("ratelimit-migrations-edited", (storage) => {
      // The edited 0001 recorded as version 1: the shipped one without its buckets and writes.
      applyAspectMigrations(storage, RateLimitSql.migrations.slice(0, 1));
      storage.sql.exec("DROP TABLE RateBucket");
      storage.sql.exec("DROP TABLE RateWrite");
      expect(schema(storage.sql)).toMatchObject({ versions: [1] });
      applyAspectMigrations(storage, RateLimitSql.migrations);
      const after = schema(storage.sql);
      expect(after.versions).toEqual([1, 2, 3]);
      expect(after.names).toContain("RateCap");
      for (const t of [...GONE, "RateWriteAt"])
        expect(after.names).not.toContain(t);
    });
  });

  it("leave a new Account with RateCap alone", async () => {
    await onFresh("ratelimit-migrations-new", (storage) => {
      applyAspectMigrations(storage, RateLimitSql.migrations);
      expect(schema(storage.sql)).toEqual({
        names: ["RateCap"],
        versions: [1, 2, 3],
      });
    });
  });
});
