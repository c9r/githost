// Durable Object schema migrations (src/migrate.ts, docs/UPGRADING.md).
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { repoStub } from "../src/env";
import { appliedMigrations, applyAspectMigrations, checkMigrations, type Migration } from "../src/migrate";
import type { Repo } from "../src/repo";
import { ACCOUNT_MIGRATIONS } from "../src/accounts/account";
import { INBOX_MIGRATIONS } from "../src/events/inbox";
import { INDEX_MIGRATIONS } from "../src/events/index-do";
import { REGISTRY_MIGRATIONS } from "../src/registry";
import { R2_LAYOUT, r2Layout } from "../src/layout";
import { REPO_MIGRATIONS } from "../src/repo/schema";
import { SEARCH_MIGRATIONS } from "../src/search/do";
import demo1 from "./fixtures/migrations/demo/0001-initial.sql";
import demo2 from "./fixtures/migrations/demo/0002-note.sql";

const DEMO: Migration[] = [
  { aspect: "demo", version: 1, name: "initial", sql: demo1 },
  { aspect: "demo", version: 2, name: "note", sql: demo2 },
];
const cols = (sql: SqlStorage, t: string) => sql.exec<{ name: string }>(`SELECT name FROM pragma_table_info('${t}')`).toArray().map((c) => c.name);

describe("DO schema migrations", () => {
  it("applies .sql entries once each, in order, and records them", async () => {
    await runInDurableObject(repoStub(env, "migrate/sql"), (_: Repo, s) => {
      expect(applyAspectMigrations(s.storage, DEMO).map((m) => m.version)).toEqual([1, 2]);
      expect(cols(s.storage.sql, "demo")).toEqual(["id", "name", "note"]);
      expect(applyAspectMigrations(s.storage, DEMO)).toEqual([]);
      expect(appliedMigrations(s.storage.sql).has("demo/2")).toBe(true);
    });
  });

  it("a failing entry rolls back whole and stays unrecorded; earlier entries stay applied", async () => {
    await runInDurableObject(repoStub(env, "migrate/fail"), (_: Repo, s) => {
      const bad: Migration = { aspect: "demo", version: 3, name: "bad", sql: "ALTER TABLE demo ADD COLUMN half TEXT; SELECT * FROM no_such_table;" };
      expect(() => applyAspectMigrations(s.storage, [...DEMO, bad])).toThrow();
      expect(cols(s.storage.sql, "demo")).toEqual(["id", "name", "note"]);
      const done = appliedMigrations(s.storage.sql);
      expect([done.has("demo/2"), done.has("demo/3")]).toEqual([true, false]);
    });
  });

  it("leaves entries it doesn't know alone (state from a newer githost, after a rollback)", async () => {
    await runInDurableObject(repoStub(env, "migrate/rollback"), (_: Repo, s) => {
      applyAspectMigrations(s.storage, DEMO);
      expect(applyAspectMigrations(s.storage, DEMO.slice(0, 1))).toEqual([]);
      expect(cols(s.storage.sql, "demo")).toContain("note");
    });
  });

  it("refuses a list with a gap or a repeat in an aspect's versions", () => {
    expect(() => checkMigrations([DEMO[1]])).toThrow(/demo version 2 where 1/);
    expect(() => checkMigrations([DEMO[0], DEMO[0]])).toThrow(/version 1 where 2/);
    expect(() => checkMigrations(REPO_MIGRATIONS)).not.toThrow();
  });

  it("a Repo DO records the R2 layout its objects are in", async () => {
    await runInDurableObject(repoStub(env, "migrate/layout"), (_: Repo, s) => {
      expect(r2Layout(s.storage.sql)).toBe(R2_LAYOUT);
      expect(appliedMigrations(s.storage.sql).has("core/2")).toBe(true);
    });
  });

  // Every Durable Object class with SQLite, its migrations, and an instance of it.
  const CLASSES = [
    { name: "Repo", list: REPO_MIGRATIONS, stub: () => repoStub(env, "migrate/old") },
    { name: "Account", list: ACCOUNT_MIGRATIONS, stub: () => env.ACCOUNT.get(env.ACCOUNT.idFromName("migrate-old")) },
    { name: "Registry", list: REGISTRY_MIGRATIONS, stub: () => env.REGISTRY.get(env.REGISTRY.idFromName("migrate-old")) },
    { name: "Index", list: INDEX_MIGRATIONS, stub: () => env.INDEX.get(env.INDEX.idFromName("migrate-old")) },
    { name: "Inbox", list: INBOX_MIGRATIONS, stub: () => env.INBOX.get(env.INBOX.idFromName("migrate-old")) },
    { name: "Search", list: SEARCH_MIGRATIONS, stub: () => env.SEARCH.get(env.SEARCH.idFromName("migrate-old")) },
  ];
  const schemaOf = (sql: SqlStorage) =>
    sql.exec<{ name: string; sql: string }>("SELECT name, sql FROM sqlite_master WHERE name NOT LIKE '\\_%' ESCAPE '\\' ORDER BY name").toArray();

  for (const c of CLASSES)
    it(`a ${c.name} DO from before versions (its tables, no record) upgrades through the baselines`, async () => {
      expect(() => checkMigrations(c.list)).not.toThrow();
      await runInDurableObject(c.stub() as DurableObjectStub, (_: unknown, s) => {
        const sql = s.storage.sql;
        const before = schemaOf(sql);
        expect(before.length).toBeGreaterThan(1);
        expect(appliedMigrations(sql).size).toBe(c.list.length);
        sql.exec("DROP TABLE _migrations");
        expect(applyAspectMigrations(s.storage, c.list).length).toBe(c.list.length);
        expect(schemaOf(sql)).toEqual(before);
      });
    });
});
