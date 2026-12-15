// D1 (program reads.md, program projects/platform/notebooks/registry-design.md): its migrations
// and the schema guard; the directory's writes under concurrency (UNIQUE decides names, the insert
// counts a plan's limit); local D1's sessions, bookmarks and batch behave as the read paths rely
// on; every D1 run and batch is a subrequest.
import type { D1Database } from "@cloudflare/workers-types";
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { Budget, budgeted } from "../src/budget";
import { Refused } from "../src/d1";
import {
  applyD1,
  D1_MIGRATIONS,
  d1Expected,
  statements,
} from "../src/d1-schema";
import { createAccountWithOwner } from "../src/directory/accounts-d1";
import {
  createRepo,
  markDeleting,
  releaseRepo,
  settleRepo,
} from "../src/directory/repos-d1";
import { mirrorSync } from "../src/mirror-sync";

const e = env;
const tables = async (db: D1Database) =>
  (
    await db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type IN ('table', 'view') ORDER BY name",
      )
      .all<{ name: string }>()
  ).results.map((r) => r.name);

describe("D1 migrations", () => {
  it("serve, the tests and a deploy bring the database up to the bundled files, recorded by name", async () => {
    expect(await tables(e.accounts)).toEqual(
      expect.arrayContaining(["accounts", "repos", "repo_facts", "agents"]),
    );
    expect(await tables(e.accounts)).not.toContain("grants"); // retired in v0.3.0 (accounts 0004)
    const names = (
      await e.accounts
        .prepare("SELECT name FROM d1_migrations ORDER BY id")
        .all<{ name: string }>()
    ).results.map((r) => r.name);
    expect(names).toEqual(D1_MIGRATIONS.accounts.map((m) => m.name));
    // Current: nothing to apply, the same count.
    expect(await applyD1(e.accounts, "accounts")).toBe(d1Expected("accounts"));
    // One database since v0.2.0: DB_INDEX went with the Index DO.
    expect(Object.keys(D1_MIGRATIONS)).toEqual(["accounts"]);
  });

  it("a pushed_at bump leaves repos_fts alone; a description change rewrites it (accounts 0013)", async () => {
    const id = 990_013;
    const db = e.accounts;
    await db
      .prepare(
        "INSERT INTO repo_facts (id, name, description, pushed_at) VALUES (?, 'fts0013', 'before', 1)",
      )
      .bind(id)
      .run();
    const run = (sql: string) => db.prepare(sql).bind(id).run();
    const ftsText = async () =>
      (
        await db
          .prepare("SELECT description FROM repos_fts WHERE rowid = ?")
          .bind(id)
          .first<{ description: string }>()
      )?.description;
    // Mark the FTS row so a rewrite would show: the trigger writes it back from repo_facts.
    await run("UPDATE repos_fts SET description = 'marked' WHERE rowid = ?");
    await run(
      "UPDATE repo_facts SET pushed_at = pushed_at + 3600000 WHERE id = ?",
    );
    expect(await ftsText()).toBe("marked");
    await run("UPDATE repo_facts SET description = 'after' WHERE id = ?");
    expect(await ftsText()).toBe("after");
    const found = await db
      .prepare("SELECT rowid FROM repos_fts WHERE repos_fts MATCH 'after'")
      .all<{ rowid: number }>();
    expect(found.results.map((r) => r.rowid)).toContain(id);
    await db.prepare("DELETE FROM repo_facts WHERE id = ?").bind(id).run();
  });

  it("splits files at statement ends, without comments", () => {
    expect(
      statements(
        "-- a; comment\nCREATE TABLE a (x);\nCREATE INDEX i\n  ON a(x);\n",
      ),
    ).toEqual(["CREATE TABLE a (x)", "CREATE INDEX i\n  ON a(x)"]);
  });

  it("a write refuses (upgrading) while the database is a migration behind the code, and nothing of it lands", async () => {
    const last = D1_MIGRATIONS.accounts[D1_MIGRATIONS.accounts.length - 1]!;
    // As if the deploy's migration step hadn't run: the code expects one more file than D1 has.
    // (Only a test removes a record: production never does, src/d1-schema.ts.)
    await e.accounts
      .prepare("DELETE FROM d1_migrations WHERE name = ?")
      .bind(last.name)
      .run();
    try {
      const err = await createAccountWithOwner(e, {
        login: "guard-behind",
        type: "User",
      }).catch((x: unknown) => x);
      expect(err).toBeInstanceOf(Refused);
      expect((err as Refused).reason).toBe("upgrading");
      expect(
        await e.accounts
          .prepare(
            "SELECT 1 AS x FROM accounts WHERE login_lc = 'guard-behind'",
          )
          .first(),
      ).toBeNull();
    } finally {
      await e.accounts
        .prepare("INSERT INTO d1_migrations (name) VALUES (?)")
        .bind(last.name)
        .run();
    }
    const made = await createAccountWithOwner(e, {
      login: "guard-behind",
      type: "User",
    });
    expect(typeof made?.id).toBe("number");
  });
});

describe("the directory's writes under concurrency", () => {
  it("of many concurrent creates of one login, exactly one gets it", async () => {
    const made = await Promise.all(
      Array.from({ length: 8 }, () =>
        createAccountWithOwner(e, { login: "Race-Login", type: "User" }),
      ),
    );
    expect(made.filter((m) => m !== undefined)).toHaveLength(1);
    // Any case is the same login.
    expect(
      await createAccountWithOwner(e, { login: "race-login", type: "User" }),
    ).toBeUndefined();
  });

  it("of many concurrent creates of one repository name, exactly one gets it; the rest hear it exists", async () => {
    await createAccountWithOwner(e, { login: "race-owner", type: "User" });
    const made = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        createRepo(e, {
          owner: "race-owner",
          name: i % 2 === 0 ? "Twin" : "twin",
          handle: "race-owner/twin",
          grantees: [],
          visibility: "private",
        }),
      ),
    );
    expect(made.filter((m) => !("error" in m))).toHaveLength(1);
    expect(
      made
        .filter((m) => "error" in m)
        .map((m) => ("error" in m ? m.error : "")),
    ).toEqual(Array(7).fill("exists"));
  });

  it("a plan's repository limit holds under concurrent creates: never more than max", async () => {
    await createAccountWithOwner(e, { login: "race-plan", type: "User" });
    const made = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        createRepo(e, {
          owner: "race-plan",
          name: `r${i}`,
          handle: `race-plan/r${i}`,
          grantees: [],
          max: 2,
          visibility: "private",
        }),
      ),
    );
    expect(made.filter((m) => !("error" in m))).toHaveLength(2);
    expect(
      made.filter((m) => "error" in m && m.error === "limit"),
    ).toHaveLength(4);
  });

  it("a create is pending until settled; a delete holds the name until released", async () => {
    await createAccountWithOwner(e, { login: "life-owner", type: "User" });
    const r = await createRepo(e, {
      owner: "life-owner",
      name: "cycle",
      handle: "life-owner/cycle",
      grantees: [],
      visibility: "private",
    });
    if ("error" in r) throw new Error(r.error);
    const state = async () =>
      (
        await e.accounts
          .prepare("SELECT state FROM repos WHERE id = ?")
          .bind(r.id)
          .first<{ state: string }>()
      )?.state;
    expect(await state()).toBe("pending");
    // A pending repository isn't one to delete yet.
    expect(await markDeleting(e, "life-owner/cycle")).toBeUndefined();
    await settleRepo(e, r.id);
    expect(await state()).toBe("ready");
    expect(await markDeleting(e, "life-owner/cycle")).toEqual({
      id: r.id,
      handle: "life-owner/cycle",
    });
    expect(await state()).toBe("deleting");
    const again = await createRepo(e, {
      owner: "life-owner",
      name: "cycle",
      handle: "life-owner/cycle",
      grantees: [],
      visibility: "private",
    });
    expect(again).toEqual({ error: "exists" });
    expect(await releaseRepo(e, r.id)).toBe("life-owner/cycle");
    expect(await state()).toBeUndefined();
  });
});

// A scratch table of the same shape as the retired grants: these check D1 itself, not a schema.
const scratch = () =>
  e.accounts
    .prepare(
      "CREATE TABLE IF NOT EXISTS scratch (repo TEXT NOT NULL, agent TEXT NOT NULL, role TEXT NOT NULL, PRIMARY KEY (repo, agent))",
    )
    .run();

describe("local D1", () => {
  it("sessions: bookmarks advance, a bookmark reads its own write, any string is accepted", async () => {
    await scratch();
    const s0 = e.accounts.withSession("first-primary");
    expect(s0.getBookmark()).toBeNull();
    const w = await s0
      .prepare(
        "INSERT INTO scratch (repo, agent, role) VALUES ('s/r', 'a', 'reader') RETURNING agent",
      )
      .first();
    const b1 = s0.getBookmark();
    expect(b1).toMatch(/^[0-9a-f]{8}-/);
    const s1 = e.accounts.withSession(b1!);
    expect(
      await s1.prepare("SELECT agent FROM scratch WHERE repo = 's/r'").first(),
    ).toEqual(w);
    expect(s1.getBookmark()! > b1!).toBe(true);
    // Locally there are no replicas: every read is the primary's, and a garbage bookmark isn't refused.
    const r = await e.accounts
      .withSession("first-unconstrained")
      .prepare("SELECT 1")
      .all();
    expect(r.meta.served_by_primary).toBe(true);
    await expect(
      e.accounts.withSession("not-a-bookmark").prepare("SELECT 1").first(),
    ).resolves.toBeTruthy();
    await e.accounts.prepare("DELETE FROM scratch WHERE repo = 's/r'").run();
  });

  it("batch is atomic, and one JSON parameter carries many rows", async () => {
    const db = e.accounts;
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
});

describe("D1 in the subrequest budget", () => {
  it("counts each run and each batch once; prepare, bind and sessions are free", async () => {
    const b = new Budget(16, true);
    const be = budgeted(e, b, { accounts: "d1" });
    const st = be.accounts.prepare("SELECT ? AS x").bind(1);
    const s = be.accounts.withSession("first-unconstrained");
    expect(b.used).toBe(0);
    expect(await st.first("x")).toBe(1);
    await s.prepare("SELECT 1").all();
    await be.accounts.batch([
      be.accounts.prepare("SELECT 1"),
      be.accounts.prepare("SELECT 2").bind(),
    ]);
    await s.batch([s.prepare("SELECT 1"), s.prepare("SELECT 2")]);
    expect(b.used).toBe(4);
  });
});

describe("sync() (after a deploy: src/mirror-sync.ts)", () => {
  it("applies D1's migrations and reports nothing pending, idempotently", async () => {
    for (let i = 0; i < 2; i++) {
      const r = await mirrorSync(e);
      expect(await r.json()).toMatchObject({
        pending: 0,
        accounts: { pending: 0, applied: d1Expected("accounts") },
      });
    }
  });
});
