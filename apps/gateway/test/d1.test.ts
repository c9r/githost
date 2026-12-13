// D1 (program reads.md): the writer DOs migrate their databases on first use; local D1's sessions,
// bookmarks and batch behave as the read paths rely on; every D1 run and batch is a subrequest.
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { Budget, budgeted } from "../src/budget";
import { D1_MIGRATIONS, d1Version, statements } from "../src/d1migrate";
import type { Env } from "../src/env";

const e = env as unknown as Env;
const tables = async (db: D1Database) =>
  (
    await db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type IN ('table', 'view') ORDER BY name",
      )
      .all<{ name: string }>()
  ).results.map((r) => r.name);

describe("D1 migrations", () => {
  it("the Registry brings its database up to the bundled files on first use", async () => {
    const reg = e.REGISTRY.get(e.REGISTRY.idFromName("registry"));
    await reg.accountsForWrite(["acceptance"]);
    expect(await tables(e.DB_ACCOUNTS)).toEqual(
      expect.arrayContaining(["accounts", "repos", "repo_facts", "agents"]),
    );
    expect(await tables(e.DB_ACCOUNTS)).not.toContain("grants"); // retired in v0.3.0 (accounts 0004)
    await runInDurableObject(reg, (_i, state) =>
      expect(d1Version(state.storage.sql, "accounts")).toBe(
        D1_MIGRATIONS.accounts.length,
      ),
    );
    // One database since v0.2.0: DB_INDEX went with the Index DO.
    expect(Object.keys(D1_MIGRATIONS)).toEqual(["accounts"]);
  });

  it("splits files at statement ends, without comments", () => {
    expect(
      statements(
        "-- a; comment\nCREATE TABLE a (x);\nCREATE INDEX i\n  ON a(x);\n",
      ),
    ).toEqual(["CREATE TABLE a (x)", "CREATE INDEX i\n  ON a(x)"]);
  });
});

// A scratch table of the same shape as the retired grants: these check D1 itself, not a schema.
const scratch = () =>
  e.DB_ACCOUNTS.prepare(
    "CREATE TABLE IF NOT EXISTS scratch (repo TEXT NOT NULL, agent TEXT NOT NULL, role TEXT NOT NULL, PRIMARY KEY (repo, agent))",
  ).run();

describe("local D1", () => {
  it("sessions: bookmarks advance, a bookmark reads its own write, any string is accepted", async () => {
    await e.REGISTRY.get(e.REGISTRY.idFromName("registry")).accountsForWrite(
      [],
    );
    await scratch();
    const s0 = e.DB_ACCOUNTS.withSession("first-primary");
    expect(s0.getBookmark()).toBeNull();
    const w = await s0
      .prepare(
        "INSERT INTO scratch (repo, agent, role) VALUES ('s/r', 'a', 'reader') RETURNING agent",
      )
      .first();
    const b1 = s0.getBookmark();
    expect(b1).toMatch(/^[0-9a-f]{8}-/);
    const s1 = e.DB_ACCOUNTS.withSession(b1!);
    expect(
      await s1.prepare("SELECT agent FROM scratch WHERE repo = 's/r'").first(),
    ).toEqual(w);
    expect(s1.getBookmark()! > b1!).toBe(true);
    // Locally there are no replicas: every read is the primary's, and a garbage bookmark isn't refused.
    const r = await e.DB_ACCOUNTS.withSession("first-unconstrained")
      .prepare("SELECT 1")
      .all();
    expect(r.meta.served_by_primary).toBe(true);
    await expect(
      e.DB_ACCOUNTS.withSession("not-a-bookmark").prepare("SELECT 1").first(),
    ).resolves.toBeTruthy();
    await e.DB_ACCOUNTS.prepare("DELETE FROM scratch WHERE repo = 's/r'").run();
  });

  it("batch is atomic, and one JSON parameter carries many rows", async () => {
    const db = e.DB_ACCOUNTS;
    await scratch();
    await expect(
      db.batch([
        db.prepare(
          "INSERT INTO scratch (repo, agent, role) VALUES ('b/r', 'a', 'reader')",
        ),
        db.prepare(
          "INSERT INTO scratch (repo, agent, role) VALUES ('b/r', 'a', 'writer')",
        ),
      ]),
    ).rejects.toThrow();
    expect(
      await db
        .prepare("SELECT count(*) AS n FROM scratch WHERE repo = 'b/r'")
        .first("n"),
    ).toBe(0);
    const rows = Array.from({ length: 2000 }, (_, i) => [
      "b/r",
      `a${i}`,
      "reader",
    ]);
    const [, n] = await db.batch([
      db
        .prepare(
          "INSERT INTO scratch (repo, agent, role) SELECT value->>0, value->>1, value->>2 FROM json_each(?)",
        )
        .bind(JSON.stringify(rows)),
      db.prepare("SELECT count(*) AS n FROM scratch WHERE repo = 'b/r'"),
    ]);
    if (n === undefined)
      throw new Error("the batch returned no result for its count");
    expect(n.results).toEqual([{ n: 2000 }]);
    await db.prepare("DELETE FROM scratch WHERE repo = 'b/r'").run();
  });

  it("DO SQL triggers capture changed keys in the same transaction (the mirror's outbox)", async () => {
    await runInDurableObject(
      e.REGISTRY.get(e.REGISTRY.idFromName("d1-trigger")),
      (_i, state) => {
        const sql = state.storage.sql;
        sql.exec(
          "CREATE TABLE t (k TEXT PRIMARY KEY, v TEXT); CREATE TABLE ob (n INTEGER PRIMARY KEY AUTOINCREMENT, k TEXT)",
        );
        sql.exec(
          "CREATE TRIGGER t_i AFTER INSERT ON t BEGIN INSERT INTO ob (k) VALUES (NEW.k); END",
        );
        sql.exec(
          "CREATE TRIGGER t_u AFTER UPDATE ON t BEGIN INSERT INTO ob (k) VALUES (NEW.k); END",
        );
        sql.exec(
          "CREATE TRIGGER t_d AFTER DELETE ON t BEGIN INSERT INTO ob (k) VALUES (OLD.k); END",
        );
        sql.exec("INSERT INTO t VALUES ('a', '1'), ('b', '2')");
        sql.exec("UPDATE t SET v = '3' WHERE k = 'a'");
        sql.exec("DELETE FROM t WHERE k = 'a'");
        expect(
          sql
            .exec<{ k: string }>("SELECT k FROM ob ORDER BY n")
            .toArray()
            .map((r) => r.k),
        ).toEqual(["a", "b", "a", "a"]);
      },
    );
  });
});

describe("D1 in the subrequest budget", () => {
  it("counts each run and each batch once; prepare, bind and sessions are free", async () => {
    await e.REGISTRY.get(e.REGISTRY.idFromName("registry")).accountsForWrite(
      [],
    );
    const b = new Budget(16, true);
    const be = budgeted(e, b, { DB_ACCOUNTS: "d1" });
    const st = be.DB_ACCOUNTS.prepare("SELECT ? AS x").bind(1);
    const s = be.DB_ACCOUNTS.withSession("first-unconstrained");
    expect(b.used).toBe(0);
    expect(await st.first("x")).toBe(1);
    await s.prepare("SELECT 1").all();
    await be.DB_ACCOUNTS.batch([
      be.DB_ACCOUNTS.prepare("SELECT 1"),
      be.DB_ACCOUNTS.prepare("SELECT 2").bind(),
    ]);
    await s.batch([s.prepare("SELECT 1"), s.prepare("SELECT 2")]);
    expect(b.used).toBe(4);
  });
});

describe("sync() (after a deploy: src/mirror-sync.ts)", () => {
  it("each writer applies its D1 migrations and reports nothing pending, idempotently", async () => {
    const reg = e.REGISTRY.get(e.REGISTRY.idFromName("registry"));
    for (let i = 0; i < 2; i++)
      expect(await reg.sync()).toMatchObject({ pending: 0, pruning: false });
  });
});
