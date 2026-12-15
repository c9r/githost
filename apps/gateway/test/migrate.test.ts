// Durable Object schema migrations (src/migrate.ts, docs/selfhost/upgrading.md).
import { constructed } from "./construct";
import type { DurableObjectStub, SqlStorage } from "@cloudflare/workers-types";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { repoStub } from "../src/env";
import {
  appliedMigrations,
  applyAspectMigrations,
  checkMigrations,
  type Migration,
} from "../src/migrate";
import type { Repo } from "../src/repo";
import { ACCOUNT_MIGRATIONS } from "../src/accounts/account";
import { INBOX_MIGRATIONS } from "../src/events/inbox";
import { REGISTRY_MIGRATIONS } from "../src/registry";
import { R2_LAYOUT, r2Layout } from "../src/layout";
import { REPO_MIGRATIONS } from "../src/repo/schema";
import { TENANT_MIGRATIONS } from "../src/tenant";
import { migrations as RUNNER_QUEUE_MIGRATIONS } from "../src/runners/runner-queue-sql";
import demo1 from "./fixtures/migrations/demo/0001-initial.sql";
import demo2 from "./fixtures/migrations/demo/0002-note.sql";

const DEMO: readonly [Migration, Migration] = [
  { aspect: "demo", version: 1, name: "initial", sql: demo1 },
  { aspect: "demo", version: 2, name: "note", sql: demo2 },
];
const cols = (sql: SqlStorage, t: string) =>
  sql
    .exec<{ name: string }>(`SELECT name FROM pragma_table_info('${t}')`)
    .toArray()
    .map((c) => c.name);

describe("DO schema migrations", () => {
  it("applies .sql entries once each, in order, and records them", async () => {
    await runInDurableObject(
      await constructed(repoStub(env, "migrate/sql")),
      (_: Repo, s) => {
        expect(
          applyAspectMigrations(s.storage, DEMO).map((m) => m.version),
        ).toEqual([1, 2]);
        expect(cols(s.storage.sql, "demo")).toEqual(["id", "name", "note"]);
        expect(applyAspectMigrations(s.storage, DEMO)).toEqual([]);
        expect(appliedMigrations(s.storage.sql).has("demo/2")).toBe(true);
      },
    );
  });

  it("a failing entry rolls back whole and stays unrecorded; earlier entries stay applied", async () => {
    await runInDurableObject(
      await constructed(repoStub(env, "migrate/fail")),
      (_: Repo, s) => {
        const bad: Migration = {
          aspect: "demo",
          version: 3,
          name: "bad",
          sql: "ALTER TABLE demo ADD COLUMN half TEXT; SELECT * FROM no_such_table;",
        };
        expect(() =>
          applyAspectMigrations(s.storage, [...DEMO, bad]),
        ).toThrow();
        expect(cols(s.storage.sql, "demo")).toEqual(["id", "name", "note"]);
        const done = appliedMigrations(s.storage.sql);
        expect([done.has("demo/2"), done.has("demo/3")]).toEqual([true, false]);
      },
    );
  });

  it("leaves entries it doesn't know alone (state from a newer githost, after a rollback)", async () => {
    await runInDurableObject(
      await constructed(repoStub(env, "migrate/rollback")),
      (_: Repo, s) => {
        applyAspectMigrations(s.storage, DEMO);
        expect(applyAspectMigrations(s.storage, DEMO.slice(0, 1))).toEqual([]);
        expect(cols(s.storage.sql, "demo")).toContain("note");
      },
    );
  });

  it("refuses a list with a gap or a repeat in an aspect's versions", () => {
    expect(() => checkMigrations([DEMO[1]])).toThrow(/demo version 2 where 1/);
    expect(() => checkMigrations([DEMO[0], DEMO[0]])).toThrow(
      /version 1 where 2/,
    );
    expect(() => checkMigrations(REPO_MIGRATIONS)).not.toThrow();
  });

  it("a Repo DO records the R2 layout its objects are in", async () => {
    await runInDurableObject(
      await constructed(repoStub(env, "migrate/layout")),
      (_: Repo, s) => {
        expect(r2Layout(s.storage.sql)).toBe(R2_LAYOUT);
        expect(appliedMigrations(s.storage.sql).has("core/2")).toBe(true);
      },
    );
  });

  // Every Durable Object class with SQLite, its migrations, and an instance of it.
  // A new aspect's first entry is plain DDL, applied once (not idempotent): the last row checks that.
  const PLAIN: Migration = {
    aspect: "plain",
    version: 1,
    name: "initial",
    sql: "CREATE TABLE plain (id INTEGER PRIMARY KEY)",
  };
  const CLASSES = [
    {
      name: "Repo",
      list: REPO_MIGRATIONS,
      stub: () => constructed(repoStub(env, "migrate/old")),
    },
    {
      name: "Account",
      list: ACCOUNT_MIGRATIONS,
      stub: () =>
        constructed(env.ACCOUNT.get(env.ACCOUNT.idFromName("migrate-old"))),
    },
    {
      name: "Registry",
      list: REGISTRY_MIGRATIONS,
      stub: async () =>
        env.REGISTRY.get(env.REGISTRY.idFromName("migrate-old")),
    },
    {
      name: "Inbox",
      list: INBOX_MIGRATIONS,
      stub: async () => env.INBOX.get(env.INBOX.idFromName("migrate-old")),
    },
    {
      name: "Tenant",
      list: TENANT_MIGRATIONS,
      stub: async () => env.TENANT.get(env.TENANT.idFromName("migrate-old")),
    },
    {
      name: "RunnerQueue",
      list: RUNNER_QUEUE_MIGRATIONS,
      stub: () =>
        constructed(
          env.RUNNER_QUEUE.get(env.RUNNER_QUEUE.idFromName("migrate-old")),
        ),
    },
    {
      name: "Repo with a new aspect",
      list: [...REPO_MIGRATIONS, PLAIN],
      stub: () => constructed(repoStub(env, "migrate/plain")),
      apply: true,
    },
  ];
  // The mirror's triggers are not in the list: the Mirror constructor recreates them on every
  // start (src/mirror.ts), after the list has run, so they are left out here.
  const schemaOf = (sql: SqlStorage) =>
    sql
      .exec<{ name: string; sql: string }>(
        "SELECT name, sql FROM sqlite_master WHERE name NOT LIKE '\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND NOT (type = 'trigger' AND name LIKE 'mirror\\_%' ESCAPE '\\') ORDER BY name",
      )
      .toArray();
  /** Drop everything this DO's code made (not SQLite's or Cloudflare's own objects). */
  const dropAll = (sql: SqlStorage) => {
    for (const { type, name } of sql
      .exec<{ type: string; name: string }>(
        "SELECT type, name FROM sqlite_master WHERE type IN ('view', 'table') AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' ORDER BY type = 'table'",
      )
      .toArray())
      sql.exec(
        `DROP ${type === "view" ? "VIEW" : "TABLE"} IF EXISTS "${name}"`,
      );
  };

  // A state from before versions has the baselines' tables and no record. Every later entry is
  // applied once, on top of it, so only the baselines need be idempotent (docs/selfhost/upgrading.md).
  for (const c of CLASSES)
    it(`a ${c.name} DO from before versions (its tables, no record) upgrades through the list`, async () => {
      expect(() => checkMigrations(c.list)).not.toThrow();
      await runInDurableObject(
        (await c.stub()) as DurableObjectStub,
        (_: unknown, s) => {
          const sql = s.storage.sql;
          if (c.apply === true) applyAspectMigrations(s.storage, c.list);
          const after = schemaOf(sql);
          expect(after.length).toBeGreaterThan(1);
          // Records of the class's own list; a D1 writer also records its D1 files there (aspect "d1:…", src/d1migrate.ts).
          expect(
            [...appliedMigrations(sql)].filter((k) => !k.startsWith("d1:"))
              .length,
          ).toBe(c.list.length);
          dropAll(sql);
          expect(schemaOf(sql)).toEqual([]);
          const baselines = c.list.filter((m) => m.name === "baseline");
          for (const m of baselines)
            s.storage.transactionSync(() =>
              "sql" in m ? sql.exec(m.sql) : m.run(s.storage),
            );
          expect(appliedMigrations(sql).size).toBe(0);
          expect(applyAspectMigrations(s.storage, c.list).length).toBe(
            c.list.length,
          );
          expect(schemaOf(sql)).toEqual(after);
        },
      );
    });
});
