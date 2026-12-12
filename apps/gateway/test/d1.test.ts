// D1 (program reads.md): the writer DOs migrate their databases on first use; local D1's sessions,
// bookmarks and batch behave as the read paths rely on; every D1 run and batch is a subrequest.
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { Budget, budgeted } from "../src/budget";
import { D1_MIGRATIONS, d1Version, statements } from "../src/d1migrate";
import type { Env } from "../src/env";

const e = env as unknown as Env;
const tables = async (db: D1Database) =>
  (await db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'view') ORDER BY name").all<{ name: string }>()).results.map((r) => r.name);

describe("D1 migrations", () => {
  it("the Registry and the Index bring their databases up to the bundled files on first use", async () => {
    const reg = e.REGISTRY.get(e.REGISTRY.idFromName("registry"));
    await reg.accounts(["acceptance"]);
    expect(await tables(e.DB_ACCOUNTS)).toEqual(expect.arrayContaining(["accounts", "repos", "grants", "agents"]));
    await runInDurableObject(reg, (_i, state) => expect(d1Version(state.storage.sql, "accounts")).toBe(D1_MIGRATIONS.accounts.length));
    const ix = e.INDEX.get(e.INDEX.idFromName("index"));
    await runInDurableObject(ix, (_i, state) => expect(d1Version(state.storage.sql, "index")).toBe(D1_MIGRATIONS.index.length));
    expect(await tables(e.DB_INDEX)).toEqual(
      expect.arrayContaining(["feed", "repos", "access", "review_index", "accounts", "org_members", "org_base", "teams", "team_members", "team_grants"]),
    );
  });

  it("splits files at statement ends, without comments", () => {
    expect(statements("-- a; comment\nCREATE TABLE a (x);\nCREATE INDEX i\n  ON a(x);\n")).toEqual(["CREATE TABLE a (x)", "CREATE INDEX i\n  ON a(x)"]);
  });
});

describe("local D1", () => {
  it("sessions: bookmarks advance, a bookmark reads its own write, any string is accepted", async () => {
    await e.REGISTRY.get(e.REGISTRY.idFromName("registry")).accounts([]);
    const s0 = e.DB_ACCOUNTS.withSession("first-primary");
    expect(s0.getBookmark()).toBeNull();
    const w = await s0.prepare("INSERT INTO grants (repo, agent, role) VALUES ('s/r', 'a', 'reader') RETURNING agent").first();
    const b1 = s0.getBookmark();
    expect(b1).toMatch(/^[0-9a-f]{8}-/);
    const s1 = e.DB_ACCOUNTS.withSession(b1!);
    expect(await s1.prepare("SELECT agent FROM grants WHERE repo = 's/r'").first()).toEqual(w);
    expect(s1.getBookmark()! > b1!).toBe(true);
    // Locally there are no replicas: every read is the primary's, and a garbage bookmark isn't refused.
    const r = await e.DB_ACCOUNTS.withSession("first-unconstrained").prepare("SELECT 1").all();
    expect(r.meta.served_by_primary).toBe(true);
    await expect(e.DB_ACCOUNTS.withSession("not-a-bookmark").prepare("SELECT 1").first()).resolves.toBeTruthy();
    await e.DB_ACCOUNTS.prepare("DELETE FROM grants WHERE repo = 's/r'").run();
  });

  it("batch is atomic, and one JSON parameter carries many rows", async () => {
    const db = e.DB_ACCOUNTS;
    await expect(
      db.batch([
        db.prepare("INSERT INTO grants (repo, agent, role) VALUES ('b/r', 'a', 'reader')"),
        db.prepare("INSERT INTO grants (repo, agent, role) VALUES ('b/r', 'a', 'writer')"),
      ]),
    ).rejects.toThrow();
    expect(await db.prepare("SELECT count(*) AS n FROM grants WHERE repo = 'b/r'").first("n")).toBe(0);
    const rows = Array.from({ length: 2000 }, (_, i) => ["b/r", `a${i}`, "reader"]);
    const [, n] = await db.batch([
      db.prepare("INSERT INTO grants (repo, agent, role) SELECT value->>0, value->>1, value->>2 FROM json_each(?)").bind(JSON.stringify(rows)),
      db.prepare("SELECT count(*) AS n FROM grants WHERE repo = 'b/r'"),
    ]);
    expect(n.results).toEqual([{ n: 2000 }]);
    await db.prepare("DELETE FROM grants WHERE repo = 'b/r'").run();
  });

  it("DO SQL triggers capture changed keys in the same transaction (the mirror's outbox)", async () => {
    await runInDurableObject(e.REGISTRY.get(e.REGISTRY.idFromName("d1-trigger")), (_i, state) => {
      const sql = state.storage.sql;
      sql.exec("CREATE TABLE t (k TEXT PRIMARY KEY, v TEXT); CREATE TABLE ob (n INTEGER PRIMARY KEY AUTOINCREMENT, k TEXT)");
      sql.exec("CREATE TRIGGER t_i AFTER INSERT ON t BEGIN INSERT INTO ob (k) VALUES (NEW.k); END");
      sql.exec("CREATE TRIGGER t_u AFTER UPDATE ON t BEGIN INSERT INTO ob (k) VALUES (NEW.k); END");
      sql.exec("CREATE TRIGGER t_d AFTER DELETE ON t BEGIN INSERT INTO ob (k) VALUES (OLD.k); END");
      sql.exec("INSERT INTO t VALUES ('a', '1'), ('b', '2')");
      sql.exec("UPDATE t SET v = '3' WHERE k = 'a'");
      sql.exec("DELETE FROM t WHERE k = 'a'");
      expect(sql.exec<{ k: string }>("SELECT k FROM ob ORDER BY n").toArray().map((r) => r.k)).toEqual(["a", "b", "a", "a"]);
    });
  });
});

describe("D1 in the subrequest budget", () => {
  it("counts each run and each batch once; prepare, bind and sessions are free", async () => {
    await e.REGISTRY.get(e.REGISTRY.idFromName("registry")).accounts([]);
    const b = new Budget(16, true);
    const be = budgeted(e, b, { DB_ACCOUNTS: "d1" });
    const st = be.DB_ACCOUNTS.prepare("SELECT ? AS x").bind(1);
    const s = be.DB_ACCOUNTS.withSession("first-unconstrained");
    expect(b.used).toBe(0);
    expect(await st.first("x")).toBe(1);
    await s.prepare("SELECT 1").all();
    await be.DB_ACCOUNTS.batch([be.DB_ACCOUNTS.prepare("SELECT 1"), be.DB_ACCOUNTS.prepare("SELECT 2").bind()]);
    await s.batch([s.prepare("SELECT 1"), s.prepare("SELECT 2")]);
    expect(b.used).toBe(4);
  });
});

describe("sync() (after a deploy: src/mirror-sync.ts)", () => {
  it("each writer applies its D1 migrations and reports nothing pending, idempotently", async () => {
    for (const stub of [e.REGISTRY.get(e.REGISTRY.idFromName("registry")), e.INDEX.get(e.INDEX.idFromName("index"))])
      for (let i = 0; i < 2; i++) expect(await stub.sync()).toMatchObject({ pending: 0, pruning: false });
    expect(await e.DB_INDEX.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'feed'").first("n")).toBe(1);
  });
});
