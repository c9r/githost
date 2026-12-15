// Export and restore, the Repo DO's side (src/repo/export.ts, docs/selfhost/backup.md). The whole path, through
// the API and git on seeded state, is tests/upgrade (export-check.ts).
import { constructed } from "./construct";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { repoStub } from "../src/env";
import type { Repo } from "../src/repo";
import {
  EXPORT_FORMAT,
  type ExportManifest,
  NOT_EXPORTED,
  refreshSnapshotTriggers,
} from "../src/repo/export";
import { searchIssues } from "../src/search/repo";
import { ISSUE_FIELDS, parseMeta } from "../src/search/metaquery";

describe("repository export and restore (DO side)", () => {
  it("round-trips rows, scrubs webhook secrets, and lands under the new repository's identity", async () => {
    const a = await constructed(repoStub(env, "exp/a"));
    const b = await constructed(repoStub(env, "exp/b"));
    const m = await runInDurableObject(a, async (r: Repo, s) => {
      const sql = s.storage.sql;
      sql.exec(
        "INSERT OR REPLACE INTO meta (k, v) VALUES ('key', 'r101'), ('full_name', 'exp/a')",
      );
      sql.exec(
        "INSERT INTO labels (name, color, created_at) VALUES ('bug', 'ff0000', 1), ('docs', '00ff00', 2)",
      );
      sql.exec(
        "INSERT INTO hooks (events, config, created_at, updated_at) VALUES ('[\"push\"]', ?, 1, 1)",
        JSON.stringify({ url: "https://example.com/h", secret: "s3cret" }),
      );
      sql.exec(
        "INSERT INTO packs (key, objects, bytes, agent, at) VALUES ('r101/abc.pack', 3, 100, 'x', 1)",
      );
      // Searchable text: its indexes aren't exported, the restore rebuilds them from the rows.
      sql.exec(
        "INSERT INTO issues (number, title, body, author, author_kind, created_at, updated_at) VALUES (1, 'Wombat burrow', '', 'ann', 'user', 1, 1)",
      );
      sql.exec(
        "INSERT INTO comments (review, author, author_kind, body, revision, at) VALUES (1, 'bob', 'user', 'echidna spotted', 0, 1)",
      );
      const man = await r.exportStart();
      // Writes after the snapshot aren't in it.
      sql.exec(
        "INSERT INTO labels (name, color, created_at) VALUES ('later', '0000ff', 3)",
      );
      return man;
    });
    expect(m.format).toBe(EXPORT_FORMAT);
    expect(m.tables.find((t) => t.name === "labels")?.rows).toBe(2);
    expect(m.tables.some((t) => t.name in NOT_EXPORTED)).toBe(false);
    expect(m.packs).toEqual([
      { key: "{key}/abc.pack", r2: "r101/abc.pack", bytes: 100, objects: 3 },
    ]);
    const pages = await runInDurableObject(a, (r: Repo) =>
      m.tables.map((t) => {
        const page = r.exportRows(m.id, t.name, 0);
        if (page === undefined || "gone" in page)
          throw new Error(
            `no export page for ${t.name}: ${JSON.stringify(page)}`,
          );
        return { name: t.name, ...page };
      }),
    );
    const hooks = pages.find((p) => p.name === "hooks");
    if (hooks === undefined) throw new Error("no hooks table in the export");
    const [hook] = hooks.rows;
    if (hook === undefined)
      throw new Error("no row in the exported hooks table");
    expect(hook[hooks.columns.indexOf("config")]).toBe(
      JSON.stringify({ url: "https://example.com/h" }),
    );

    const out = await runInDurableObject(b, async (r: Repo, s) => {
      s.storage.sql.exec(
        "INSERT OR REPLACE INTO meta (k, v) VALUES ('key', 'r202'), ('full_name', 'exp/b')",
      );
      const start = await r.restoreStart(m);
      if (!("ok" in start)) throw new Error(start.error);
      for (const p of pages)
        if (p.rows.length > 0)
          r.restoreRows(start.ok, p.name, p.columns, p.rows);
      const done = await r.restoreCommit(start.ok);
      const sql = s.storage.sql;
      return {
        done,
        labels: sql
          .exec<{ name: string }>("SELECT name FROM labels ORDER BY id")
          .toArray()
          .map((x) => x.name),
        pack: sql.exec<{ key: string }>("SELECT key FROM packs").one().key,
        key: sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = 'key'").one()
          .v,
        hookActive: sql
          .exec<{ active: number }>("SELECT active FROM hooks")
          .one().active,
        staging: sql
          .exec(
            "SELECT name FROM sqlite_master WHERE name LIKE '\\_r\\_%' ESCAPE '\\'",
          )
          .toArray().length,
        found: ["wombat", "echidna"].map(
          (w) =>
            searchIssues(
              sql,
              parseMeta(w, ISSUE_FIELDS, []),
              { issues: true, pulls: true },
              { offset: 0, limit: 5, sort: undefined, order: "desc" },
            ).total,
        ),
        integrity:
          (sql.exec(
            "INSERT INTO issues_fts (issues_fts) VALUES ('integrity-check')",
          ),
          sql.exec(
            "INSERT INTO comments_fts (comments_fts) VALUES ('integrity-check')",
          ),
          "ok"),
      };
    });
    expect("ok" in out.done).toBe(true);
    expect(out.labels).toEqual(["bug", "docs"]);
    expect(out.pack).toBe("r202/abc.pack");
    expect(out.key).toBe("r202");
    expect(out.hookActive).toBe(0);
    expect(out.staging).toBe(0);
    expect(out.found).toEqual([1, 1]);
    expect(m.not_exported).toHaveProperty("issues_fts");
    expect(m.tables.some((t) => /_fts(_|$)/.test(t.name))).toBe(false);
  });

  it("pages one moment without copying the repository: later changes, deletes, replaces and inserts don't show", async () => {
    await runInDurableObject(
      await constructed(repoStub(env, "exp/cow")),
      async (r: Repo, s) => {
        const sql = s.storage.sql;
        sql.exec(
          "INSERT OR REPLACE INTO meta (k, v) VALUES ('key', 'r404'), ('full_name', 'exp/cow'), ('note', 'before')",
        );
        for (const [n, c] of [
          ["bug", "f00"],
          ["docs", "0f0"],
          ["perf", "00f"],
        ])
          sql.exec(
            "INSERT INTO labels (name, color, created_at) VALUES (?, ?, 1)",
            n,
            c,
          );
        sql.exec("CREATE TABLE plain (x TEXT)");
        sql.exec("INSERT INTO plain (x) VALUES ('one'), ('two')");
        const size0 = s.storage.sql.databaseSize;
        const m = await r.exportStart();
        // No copy of the tables: the snapshot is triggers and empty shadows.
        expect(s.storage.sql.databaseSize - size0).toBeLessThan(2 << 20);
        sql.exec("UPDATE labels SET color = 'fff' WHERE name = 'bug'");
        sql.exec("UPDATE labels SET color = 'eee' WHERE name = 'bug'"); // a second change keeps the first copy
        sql.exec("DELETE FROM labels WHERE name = 'docs'");
        sql.exec(
          "INSERT INTO labels (name, color, created_at) VALUES ('later', '123', 2)",
        );
        sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('note', 'after')"); // REPLACE: delete triggers don't fire
        // Without AUTOINCREMENT, a new row can take the moment's highest rowid after that row is
        // deleted: its saved copy hides the newcomer.
        sql.exec(
          "DELETE FROM plain WHERE rowid = (SELECT max(rowid) FROM plain)",
        );
        sql.exec("INSERT INTO plain (x) VALUES ('newcomer')");
        expect(
          sql.exec<{ r: number }>("SELECT max(rowid) AS r FROM plain").one().r,
        ).toBe(2);
        const read = (t: string) => {
          const p = r.exportRows(m.id, t, 0) as {
            columns: string[];
            rows: unknown[][];
          };
          return p.rows.map((row) =>
            Object.fromEntries(p.columns.map((c, i) => [c, row[i]])),
          );
        };
        expect(read("labels").map((l) => [l.name, l.color])).toEqual([
          ["bug", "f00"],
          ["docs", "0f0"],
          ["perf", "00f"],
        ]);
        expect(read("meta").find((x) => x.k === "note")?.v).toBe("before");
        expect(read("plain").map((x) => x.x)).toEqual(["one", "two"]);
        expect(m.tables.find((t) => t.name === "labels")?.rows).toBe(3);
        // The live tables are as written; dropping the export removes triggers and shadows.
        expect(await r.exportDrop(m.id)).toBe(true);
        sql.exec("UPDATE labels SET color = '000' WHERE name = 'perf'");
        const left = sql
          .exec(
            "SELECT name FROM sqlite_master WHERE name LIKE '\\_x\\_%' ESCAPE '\\' AND name != '_x_state'",
          )
          .toArray();
        expect(left).toEqual([]);
      },
    );
  });

  // Retention (PRODUCT.md): what githost keeps forever, an export must carry. Every table is
  // exported unless NOT_EXPORTED names it with a reason, so a new table from any stream is
  // exported by default; this catches the other ways out: a stale entry, an empty reason, or a
  // table whose name starts with "_" (export skips those as its own and SQLite's).
  it("covers every table of a Repo DO: exported, or not exported with a reason", async () => {
    await runInDurableObject(
      await constructed(repoStub(env, "exp/cover")),
      async (r: Repo, s) => {
        const sql = s.storage.sql;
        const m = await r.exportStart();
        const all = sql
          .exec<{ name: string }>(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name NOT LIKE '\\_x\\_%' ESCAPE '\\' AND name NOT LIKE '\\_r\\_%' ESCAPE '\\'",
          )
          .toArray()
          .map((t) => t.name)
          .sort();
        // An FTS5 table's shadow tables (<name>_data, _idx, …) belong to it, as export.ts's userTables says.
        const virtual = sql
          .exec<{ name: string }>(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND sql LIKE 'CREATE VIRTUAL TABLE%'",
          )
          .toArray()
          .map((t) => t.name);
        const own = all.filter(
          (n) =>
            !virtual.some(
              (v) =>
                n.startsWith(`${v}_`) &&
                /^(data|idx|docsize|config|content)$/.test(
                  n.slice(v.length + 1),
                ),
            ),
        );
        const exported = new Set(m.tables.map((t) => t.name));
        const unaccounted = own.filter(
          (t) => !exported.has(t) && !(t in NOT_EXPORTED),
        );
        expect(
          unaccounted,
          "tables neither exported nor in NOT_EXPORTED (src/repo/export.ts)",
        ).toEqual([]);
        const stale = Object.keys(NOT_EXPORTED).filter((t) => !own.includes(t));
        expect(
          stale,
          "NOT_EXPORTED names tables a Repo DO doesn't have",
        ).toEqual([]);
        for (const [t, why] of Object.entries(NOT_EXPORTED))
          expect(
            why.length,
            `NOT_EXPORTED.${t} needs a reason`,
          ).toBeGreaterThan(10);
        // Paging bounds the moment by rowid: an exported table without rowids can't be exported.
        const noRowid = sql
          .exec<{ name: string; sql: string }>(
            "SELECT name, sql FROM sqlite_master WHERE type = 'table'",
          )
          .toArray()
          .filter((t) => exported.has(t.name) && /without\s+rowid/i.test(t.sql))
          .map((t) => t.name);
        expect(noRowid, "exported tables WITHOUT ROWID").toEqual([]);
      },
    );
  });

  it("pins the snapshot's packs against a repack's clean-up until the export is dropped", async () => {
    await runInDurableObject(
      await constructed(repoStub(env, "exp/pin")),
      async (r: Repo, s) => {
        const sql = s.storage.sql;
        sql.exec(
          "INSERT OR REPLACE INTO meta (k, v) VALUES ('key', 'r303'), ('full_name', 'exp/pin')",
        );
        sql.exec(
          "INSERT INTO packs (key, objects, bytes, agent, at) VALUES ('r303/old.pack', 3, 100, 'x', 1)",
        );
        const m = await r.exportStart();
        // A repack retires the pack long ago (past the grace period): the snapshot still holds it.
        sql.exec("DELETE FROM packs");
        sql.exec(
          "INSERT INTO pack_garbage (key, at) VALUES ('r303/old.pack', 1), ('r303/other.pack', 1)",
        );
        const collect = () => r["collectPacks"]();
        await collect();
        const left = () =>
          sql
            .exec<{ key: string }>("SELECT key FROM pack_garbage ORDER BY key")
            .toArray()
            .map((x) => x.key);
        expect(left()).toEqual(["r303/old.pack"]);
        expect(await s.storage.getAlarm()).not.toBeNull();
        // Dropping the export lets it go.
        expect(await r.exportDrop(m.id)).toBe(true);
        expect(left()).toEqual([]);
      },
    );
  });

  it("refuses another format, a malformed manifest, an export from a newer githost, and a repository that isn't empty", async () => {
    const base: ExportManifest = await runInDurableObject(
      await constructed(repoStub(env, "exp/c")),
      (r: Repo) => r.exportStart(),
    );
    await runInDurableObject(
      await constructed(repoStub(env, "exp/d")),
      async (r: Repo, s) => {
        const err = (x: { ok: string } | { error: string }) =>
          "error" in x ? x.error : "";
        expect(
          err(await r.restoreStart({ ...base, format: EXPORT_FORMAT + 1 })),
        ).toMatch(/format/);
        expect(
          err(
            await r.restoreStart({
              ...base,
              migrations: [...base.migrations, "core/999"],
            }),
          ),
        ).toMatch(/newer githost.*upgrade this instance first/);
        // The client sends the manifest: one of this format but not an export's shape is refused, not thrown on.
        expect(err(await r.restoreStart({ format: EXPORT_FORMAT }))).toMatch(
          /not a githost export's manifest/,
        );
        expect(
          err(await r.restoreStart({ ...base, tables: [{ rows: 1 }] })),
        ).toMatch(/not a githost export's manifest/);
        s.storage.sql.exec(
          "INSERT INTO refs (name, oid) VALUES ('refs/heads/main', ?)",
          "a".repeat(40),
        );
        expect(err(await r.restoreStart(base))).toMatch(/empty repository/);
      },
    );
  });
  it("lets an upsert change a row while an export is open, and keeps the row as it was", async () => {
    const a = await constructed(repoStub(env, "exp/upsert"));
    const m = await runInDurableObject(a, async (r: Repo, s) => {
      const sql = s.storage.sql;
      sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('record_gen', '1')");
      const man = await r.exportStart();
      // record.ts's and the retention job's writes: an upsert fires the insert trigger and then the
      // update trigger on one row, and the outer statement overrides a trigger's OR IGNORE.
      for (let i = 0; i < 3; i++)
        sql.exec(
          "INSERT INTO meta (k, v) VALUES ('record_gen', '1') ON CONFLICT (k) DO UPDATE SET v = CAST(v AS INTEGER) + 1",
        );
      sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('record_gen', '9')");
      sql.exec(
        "INSERT INTO meta (k, v) VALUES ('new_key', 'x') ON CONFLICT (k) DO UPDATE SET v = excluded.v",
      );
      return man;
    });
    const page = await runInDurableObject(a, (r: Repo) =>
      r.exportRows(m.id, "meta", 0),
    );
    if (page === undefined || "gone" in page) throw new Error("no meta page");
    const k = page.columns.indexOf("k");
    const v = page.columns.indexOf("v");
    const gen = page.rows.find((row) => row[k] === "record_gen");
    expect(gen?.[v]).toBe("1");
    expect(page.rows.some((row) => row[k] === "new_key")).toBe(false);
  });

  it("replaces an older githost's snapshot triggers at start, so its upserts stop failing", async () => {
    const a = await constructed(repoStub(env, "exp/old-triggers"));
    await runInDurableObject(a, async (r: Repo, s) => {
      const sql = s.storage.sql;
      sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('record_gen', '1')");
      await r.exportStart();
      // The triggers v0.9.0 installed on meta: the save relied on OR IGNORE.
      const top = sql
        .exec<{ top: number }>("SELECT max(rowid) AS top FROM meta")
        .one().top;
      const save = (where: string) =>
        `INSERT OR IGNORE INTO _x_o_meta SELECT rowid, * FROM meta WHERE rowid <= ${String(top)} AND (${where});`;
      sql.exec("DROP TRIGGER _x_u_meta");
      sql.exec("DROP TRIGGER _x_i_meta");
      sql.exec(
        `CREATE TRIGGER _x_u_meta BEFORE UPDATE ON meta BEGIN ${save("rowid = OLD.rowid OR (k = NEW.k)")} END`,
      );
      sql.exec(
        `CREATE TRIGGER _x_i_meta BEFORE INSERT ON meta BEGIN ${save("k = NEW.k")} END`,
      );
      const upsert = () =>
        sql.exec(
          "INSERT INTO meta (k, v) VALUES ('record_gen', '1') ON CONFLICT (k) DO UPDATE SET v = CAST(v AS INTEGER) + 1",
        );
      expect(upsert).toThrow(/UNIQUE constraint failed: _x_o_meta._rowid_/);
      s.storage.transactionSync(() => refreshSnapshotTriggers(sql));
      upsert();
      upsert();
      expect(
        sql
          .exec<{ v: string }>("SELECT v FROM meta WHERE k = 'record_gen'")
          .one().v,
      ).toBe("3");
    });
  });
});
