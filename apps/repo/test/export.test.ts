// A repository's export (design/export-restore.md; parity B-1..B-5): every table classified, the
// snapshot's moment held while writes go on, the people its rows name, and its objects by path,
// all through RepoService as api calls it.
import type { SqlStorage } from "@cloudflare/workers-types";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type {
  DurableObjectState,
  DurableObjectStub,
} from "@cloudflare/workers-types";
import type { Principal } from "@githost/lib/claims";
import { type Migration, Schema } from "@githost/lib/migrate";
import { describe, expect, it } from "vitest";
import * as ExportOps from "../src/export/export-ops.ts";
import * as ExportSql from "../src/export/export-sql.ts";
import { EXPORTED, NOT_EXPORTED } from "../src/export/export-tables.ts";
import { HOLD_MS, type Manifest } from "../src/export/export.ts";
import { PROJECT_TABLES, TENANT_TABLES } from "../src/export/owner-tables.ts";
import * as PacksSql from "../src/packs/packs-sql.ts";
import * as RestoreOps from "../src/export/restore-ops.ts";
import * as RestoreSql from "../src/export/restore-sql.ts";
import { MIGRATIONS, type RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Repo from "../src/repo/repo.ts";
import { portsFromEnv } from "../src/repo/ports.ts";
import * as Said from "../src/said/said.ts";
import { handleRepoService } from "../src/service.ts";
import { addRepo } from "./directory.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";

const A = "a".repeat(40);
const B = "b".repeat(40);
const OWNER_ID = 11;
const OTHER_ID = 12;

const user = (id: number, login: string): Principal => ({
  kind: "user",
  id,
  login,
  owner: null,
  chain: [],
  token: null,
  credential: { kind: "signed-in" },
  session: null,
  grantVersion: null,
});
const OWNER = user(OWNER_ID, "acme");
const OTHER = user(OTHER_ID, "other");

let next = 7100;

const domain = (repoId: number): DurableObjectStub<RepoDomain> =>
  env.RepoDomain.getByName(
    "r" + String(repoId),
  ) as DurableObjectStub<RepoDomain>;

function sql<T>(
  repoId: number,
  f: (s: DurableObjectState["storage"]["sql"]) => T,
): Promise<T> {
  return runInDurableObject(
    domain(repoId),
    (_: RepoDomain, state: DurableObjectState) =>
      state.storage.transactionSync(() => f(state.storage.sql)),
  );
}

/** A repository of acme's, constructed and in the directory. */
async function repository(
  visibility: Repo.Visibility,
  /** The administrator whose restore makes it, if one does. */
  restorer?: number,
): Promise<{ name: string; repoId: number }> {
  const repoId = next++;
  const name = "export-" + String(repoId);
  await addRepo(env.directory, {
    ownerId: OWNER_ID,
    owner: "acme",
    repoId,
    name,
  });
  const construct = await testSeal({
    iss: "repo",
    key: TEST_KEYS.repoPrivate,
    sub: { kind: "service", purpose: "construct", anonymous: true },
  });
  const made = await domain(repoId).fetch("https://repo/", {
    method: "POST",
    headers: { authorization: "Bearer " + construct },
    body: JSON.stringify({
      repoId,
      ownerId: OWNER_ID,
      tenantId: OWNER_ID,
      name,
      visibility,
      ...(restorer === undefined ? {} : { restorer }),
    }),
  });
  expect(made.status).toBe(201);
  return { name, repoId };
}

/** The repository's payer as a fake that takes every reservation: what each one asked for. */
async function payer(repoId: number): Promise<number[]> {
  const reserved: number[] = [];
  await runInDurableObject(domain(repoId), (instance: RepoDomain) => {
    const real = portsFromEnv(env);
    instance.ports = {
      ...real,
      tenant: {
        ...real.tenant,
        reserve: async (_t, r) => {
          reserved.push(r.bytes);
          return { ok: true, reservationId: "res-" + String(repoId) };
        },
        settle: () => Promise.resolve(),
      },
    };
    instance.context = undefined;
  });
  return reserved;
}

/** api's S(api, export) on `who`'s seal. */
async function exportClaim(who: Principal): Promise<string> {
  return testSeal({
    iss: "api",
    key: TEST_KEYS.apiPrivate,
    sub: {
      kind: "service",
      purpose: "export",
      on: await testSeal({ iss: "auth", key: TEST_KEYS.authPrivate, sub: who }),
    },
  });
}

/** api's S(api, instance-restore) acting for the account `forId`: the only claim a restore takes. */
function restoreClaim(forId: number): Promise<string> {
  return testSeal({
    iss: "api",
    key: TEST_KEYS.apiPrivate,
    sub: { kind: "service", purpose: "instance-restore", for: forId },
  });
}

/** RepoService's /export/acme/:name + `path`, as api calls it. */
async function call(
  name: string,
  method: string,
  path: string,
  who: Principal = OWNER,
): Promise<Response> {
  return handleRepoService(
    new Request("https://repo/export/acme/" + name + path, {
      method,
      headers: { authorization: "Bearer " + (await exportClaim(who)) },
    }),
    env,
  );
}

/** RepoService's /restore/acme/:name + `path`, as api calls it, with a JSON or a byte body. */
async function restore(
  name: string,
  method: string,
  path: string,
  body?: unknown,
  forId: number = OWNER_ID,
): Promise<Response> {
  const bytes =
    body instanceof Uint8Array
      ? body
      : body === undefined
        ? undefined
        : new TextEncoder().encode(JSON.stringify(body));
  return handleRepoService(
    new Request("https://repo/restore/acme/" + name + path, {
      method,
      headers: {
        authorization: "Bearer " + (await restoreClaim(forId)),
        ...(bytes === undefined
          ? {}
          : { "content-length": String(bytes.length) }),
      },
      ...(bytes === undefined ? {} : { body: bytes }),
    }),
    env,
  );
}

async function body<T>(res: Response, status = 200): Promise<T> {
  expect(res.status, await res.clone().text()).toBe(status);
  return res.json<T>();
}

describe("export: the tables", () => {
  it("classifies every table the migrations make, and names only columns and tables there are", async () => {
    const r = await repository("private");
    const found = await sql(r.repoId, (s) => ({
      unclassified: ExportSql.unclassified(s),
      tables: s
        .exec<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'table'",
        )
        .toArray()
        .map((t) => t.name),
      columns: Object.fromEntries(
        ExportSql.userTables(s).map((t) => [
          t.name,
          s
            .exec<{ name: string }>(
              "SELECT name FROM pragma_table_info(?)",
              t.name,
            )
            .toArray()
            .map((c) => c.name),
        ]),
      ),
    }));
    expect(found.unclassified).toEqual([]);
    // Nothing classified that isn't a table: a dropped one leaves no stale entry.
    expect(
      [...Object.keys(EXPORTED), ...Object.keys(NOT_EXPORTED)].filter(
        (t) => !found.tables.includes(t),
      ),
    ).toEqual([]);
    expect(Object.keys(EXPORTED).filter((t) => t in NOT_EXPORTED)).toEqual([]);
    // Every id column an exported table declares is one of its columns.
    expect(
      Object.entries(EXPORTED).flatMap(([t, ids]) =>
        Object.keys(ids)
          .filter((c) => !(found.columns[t] ?? []).includes(c))
          .map((c) => t + "." + c),
      ),
    ).toEqual([]);
  });
});

describe("export: the owner's tables", () => {
  /** Every table in an object its Domain has just built. */
  const tablesOf = (
    objects: DurableObjectNamespace,
    name: string,
  ): Promise<string[]> =>
    runInDurableObject(
      objects.getByName(name),
      (o, state: DurableObjectState) => {
        const schema: unknown = Reflect.get(o, "schema");
        if (!(schema instanceof Schema)) throw new Error("no schema to build");
        schema.build();
        return state.storage.sql
          .exec<{ name: string }>(
            "SELECT name FROM sqlite_master WHERE type = 'table'",
          )
          .toArray()
          .map((t) => t.name)
          .filter((t) => !t.startsWith("_cf_"));
      },
    );

  it.each([
    ["Tenant", "t990001", TENANT_TABLES],
    ["Project", "p990001", PROJECT_TABLES],
  ] as const)(
    "sorts every table of the %s: in a backup, missing from it, or not for one",
    async (kind, name, lists) => {
      const made = await tablesOf(
        kind === "Tenant" ? env.TenantDomain : env.ProjectDomain,
        name,
      );
      const sorted = [lists.carried, lists.missing, lists.leftOut].flatMap(
        (l) => Object.keys(l),
      );
      // A table here is new and unsorted: say in owner-tables.ts whether a backup holds it.
      expect(made.filter((t) => !sorted.includes(t))).toEqual([]);
      // One here is gone: take its line out.
      expect(sorted.filter((t) => !made.includes(t))).toEqual([]);
      // And none stands in two lists.
      expect(sorted.filter((t, i) => sorted.indexOf(t) !== i)).toEqual([]);
    },
  );
});

describe("RepoService /export", () => {
  it("leaves out a table the classification doesn't name, and says so, and exports the rest", async () => {
    const r = await repository("private");
    await sql(r.repoId, (s) => {
      s.exec("CREATE TABLE stray_notes (id INTEGER PRIMARY KEY, note TEXT)");
      s.exec("INSERT INTO stray_notes (note) VALUES ('a'), ('b')");
      s.exec(
        "CREATE TABLE stray_links (a TEXT PRIMARY KEY, b TEXT) WITHOUT ROWID",
      );
    });
    // And an id column the classification names that this table lacks.
    await sql(r.repoId, (s) => {
      s.exec("ALTER TABLE kept_removals RENAME COLUMN owner_id TO was_owner");
    });
    const m = await body<Manifest>(await call(r.name, "POST", ""), 201);
    const short = m.tables.find((t) => t.name === "kept_removals");
    expect(short?.ids).toEqual({ account_id: "account" });
    expect(short?.missing_ids).toEqual(["owner_id"]);
    expect(
      m.tables.filter((t) => t.missing_ids !== undefined).map((t) => t.name),
    ).toEqual(["kept_removals"]);
    expect(m.unlisted).toEqual({ stray_links: 0, stray_notes: 2 });
    expect(m.tables.map((t) => t.name)).not.toContain("stray_notes");
    expect(
      (await call(r.name, "GET", `/${m.id}/tables/stray_notes`)).status,
    ).toBe(404);
    expect(m.tables.length).toBeGreaterThan(50);
    for (const t of m.tables) {
      const page = await body<{ rows: unknown[] }>(
        await call(r.name, "GET", `/${m.id}/tables/${t.name}`),
      );
      expect(page.rows.length, t.name).toBe(t.rows);
    }
    // The live table keeps its rows: left out of the copy, never touched.
    expect(
      await sql(
        r.repoId,
        (s) =>
          s.exec<{ n: number }>("SELECT COUNT(*) AS n FROM stray_notes").one()
            .n,
      ),
    ).toBe(2);
  });

  it("never copies what each agent spent on each issue here (rev-auth, program #389)", async () => {
    const r = await repository("private");
    await sql(r.repoId, (s) => {
      s.exec(
        "INSERT INTO costs (subject, agent_id, budget_id, owner_id, micro_usd, at) VALUES ('#1', ?, 1, 1, 4200000, 1)",
        OTHER_ID,
      );
    });
    const m = await body<Manifest>(await call(r.name, "POST", ""), 201);
    expect(m.tables.map((t) => t.name)).not.toContain("costs");
    const res = await call(r.name, "GET", `/${m.id}/tables/costs`);
    expect(res.status).toBe(404);
  });

  it("snapshots a moment: rows changed, removed or added after it are paged as they were", async () => {
    const r = await repository("private");
    const pack = "r" + String(r.repoId) + "/1-x.pack";
    await sql(r.repoId, (s) => {
      s.exec(
        "INSERT INTO refs (name, oid, peeled) VALUES ('refs/heads/main', ?, NULL)",
        A,
      );
      s.exec(
        "INSERT INTO refs (name, oid, peeled) VALUES ('refs/heads/dev', ?, NULL)",
        A,
      );
      s.exec(
        "INSERT INTO watches (account_id, watch_id, ref, paths, created_at, updated_at) VALUES (?, 'w1', 'main', '[]', 1, 1)",
        OWNER_ID,
      );
      s.exec(
        "INSERT INTO packs (key, objects, bytes, agent, at) VALUES (?, 3, 4, 'git/2.50', 1)",
        pack,
      );
    });
    const m = await body<Manifest>(await call(r.name, "POST", ""), 201);
    expect(m).toMatchObject({
      format: 2,
      repo: { full_name: "acme/" + r.name, visibility: "private" },
      packs: [{ key: "{key}/1-x.pack", r2: pack, bytes: 4, objects: 3 }],
      prefixes: ["ci/{key}/logs/", "releases/{id}/"],
    });
    expect(m.tables[0]?.name).toBe("people");
    expect(m.tables.find((t) => t.name === "refs")?.rows).toBe(2);
    // Writes go on: an upsert, an update, a delete and inserts, on a rowid table and a copied one.
    await sql(r.repoId, (s) => {
      s.exec(
        "INSERT INTO refs (name, oid, peeled) VALUES ('refs/heads/main', ?, NULL) ON CONFLICT (name) DO UPDATE SET oid = excluded.oid",
        B,
      );
      s.exec("DELETE FROM refs WHERE name = 'refs/heads/dev'");
      s.exec(
        "INSERT INTO refs (name, oid, peeled) VALUES ('refs/heads/new', ?, NULL)",
        B,
      );
      s.exec("DELETE FROM watches WHERE watch_id = 'w1'");
      s.exec(
        "INSERT INTO watches (account_id, watch_id, ref, paths, created_at, updated_at) VALUES (?, 'w2', 'main', '[]', 2, 2)",
        OTHER_ID,
      );
    });
    type Page = { columns: string[]; rows: unknown[][]; next: number | null };
    const page = async (table: string): Promise<Page> =>
      body<Page>(await call(r.name, "GET", `/${m.id}/tables/${table}`));
    const refs = await page("refs");
    expect(refs.columns).toEqual(["name", "oid", "peeled"]);
    expect(refs.rows).toEqual(
      expect.arrayContaining([
        ["refs/heads/main", A, null],
        ["refs/heads/dev", A, null],
      ]),
    );
    expect(refs.rows).toHaveLength(2);
    expect(refs.next).toBeNull();
    expect((await page("watches")).rows).toEqual([
      [OWNER_ID, "w1", "main", "[]", 1, 1, null, null, null],
    ]);
    // Who the rows name, with their logins: a restore resolves them first.
    expect(await page("people")).toEqual({
      columns: ["id", "login"],
      rows: [[OWNER_ID, "acme"]],
      next: null,
    });
    // The live tables are as written.
    expect(
      await sql(r.repoId, (s) =>
        s.exec("SELECT name, oid FROM refs ORDER BY name").toArray(),
      ),
    ).toEqual([
      { name: "refs/heads/main", oid: B },
      { name: "refs/heads/new", oid: B },
    ]);
    // B-3: a page starts after a whole row number; a table not in the export is 404.
    expect(
      (await call(r.name, "GET", `/${m.id}/tables/refs?after=-1`)).status,
    ).toBe(400);
    expect(
      (await call(r.name, "GET", `/${m.id}/tables/refs?after=1.5`)).status,
    ).toBe(400);
    expect((await call(r.name, "GET", `/${m.id}/tables/stored`)).status).toBe(
      404,
    );
    // Its packs stay out of collection while it's open, and are collectable once it ends.
    const collectable = (): Promise<string[]> =>
      sql(r.repoId, (s) => {
        PacksSql.insertGarbage(s, pack, "test", 0);
        s.exec("DELETE FROM packs WHERE key = ?", pack);
        return PacksSql.selectCollectable(s, Date.now(), 10);
      });
    expect(await collectable()).toEqual([]);
    expect((await call(r.name, "DELETE", "/" + m.id)).status).toBe(204);
    // Unpinned, it's collectable once a grace from the unpin has passed, however long it was
    // garbage before: a download begun under the snapshot has the grace to finish (rev-wire).
    const after = (dt: number): Promise<string[]> =>
      sql(r.repoId, (s) =>
        PacksSql.selectCollectable(
          s,
          Date.now() + dt - PacksSql.COLLECT_GRACE_MS,
          10,
        ),
      );
    expect(await after(0)).toEqual([]);
    expect(await after(PacksSql.COLLECT_GRACE_MS + 1000)).toEqual([pack]);
    // B-2: an export that's gone is 404, and its triggers and saved rows went with it.
    expect(
      await body(await call(r.name, "GET", "/" + m.id), 404),
    ).toMatchObject({ message: "no such export: it may have expired" });
    expect(
      await sql(r.repoId, (s) =>
        s
          .exec(
            "SELECT name FROM sqlite_master WHERE name LIKE '\\_x\\_%' ESCAPE '\\'",
          )
          .toArray(),
      ),
    ).toEqual([]);
  });

  it("a migration that adds a column and fills it runs under an open snapshot, which a backup goes on reading as it was", async () => {
    const r = await repository("private");
    await sql(r.repoId, (s) => {
      s.exec(
        "INSERT INTO refs (name, oid, peeled) VALUES ('refs/heads/main', ?, NULL)",
        A,
      );
    });
    const m = await body<Manifest>(await call(r.name, "POST", ""), 201);
    // A deploy mid-backup (githost.ai, 2026-12-17: issues/21 dropped githost/githost's snapshot
    // mid-download). The fill fires the snapshot's trigger inside the migration (rev-wire).
    const backfill: Migration = {
      aspect: "later",
      version: 1,
      name: "backfill",
      sql: "ALTER TABLE refs ADD COLUMN later INTEGER; UPDATE refs SET later = 1;",
    };
    await runInDurableObject(
      domain(r.repoId),
      (_: RepoDomain, state: DurableObjectState) => {
        ExportOps.migrate(state.storage, [...MIGRATIONS, backfill]);
      },
    );
    // Writes go on after it, and the page still reads the moment, with the moment's columns.
    await sql(r.repoId, (s) => {
      s.exec("UPDATE refs SET oid = ?, later = 2", B);
      s.exec("UPDATE repo SET pushed_at = 2");
    });
    type Page = { columns: string[]; rows: unknown[][] };
    const refs = await body<Page>(
      await call(r.name, "GET", `/${m.id}/tables/refs`),
    );
    expect(refs).toMatchObject({
      columns: ["name", "oid", "peeled"],
      rows: [["refs/heads/main", A, null]],
    });
  });

  it("a migration that drops a column the snapshot copies drops the snapshot, and migrates", async () => {
    const r = await repository("private");
    const extra: Migration = {
      aspect: "later",
      version: 1,
      name: "extra",
      sql: "ALTER TABLE refs ADD COLUMN later INTEGER;",
    };
    const gone: Migration = {
      aspect: "later",
      version: 2,
      name: "gone",
      sql: "ALTER TABLE refs DROP COLUMN later;",
    };
    await runInDurableObject(
      domain(r.repoId),
      (_: RepoDomain, state: DurableObjectState) => {
        ExportOps.migrate(state.storage, [...MIGRATIONS, extra]);
      },
    );
    const m = await body<Manifest>(await call(r.name, "POST", ""), 201);
    await runInDurableObject(
      domain(r.repoId),
      (_: RepoDomain, state: DurableObjectState) => {
        ExportOps.migrate(state.storage, [...MIGRATIONS, extra, gone]);
      },
    );
    expect(
      await sql(r.repoId, (s) => ({
        columns: s
          .exec<{ name: string }>("SELECT name FROM pragma_table_info('refs')")
          .toArray()
          .map((c) => c.name),
        left: s
          .exec(
            "SELECT name FROM sqlite_master WHERE name LIKE '\\_x\\_%' ESCAPE '\\'",
          )
          .toArray(),
      })),
    ).toEqual({ columns: ["name", "oid", "peeled"], left: [] });
    expect((await call(r.name, "GET", "/" + m.id)).status).toBe(404);
  });

  it("a migration that renames a column the snapshot holds leaves it short: it's dropped after", async () => {
    const r = await repository("private");
    const m = await body<Manifest>(await call(r.name, "POST", ""), 201);
    const renamed: Migration = {
      aspect: "later",
      version: 1,
      name: "renamed",
      sql: "ALTER TABLE refs RENAME COLUMN peeled TO peeled_oid;",
    };
    await runInDurableObject(
      domain(r.repoId),
      (_: RepoDomain, state: DurableObjectState) => {
        ExportOps.migrate(state.storage, [...MIGRATIONS, renamed]);
      },
    );
    expect((await call(r.name, "GET", "/" + m.id)).status).toBe(404);
    await sql(r.repoId, (s) => {
      s.exec(
        "INSERT INTO refs (name, oid, peeled_oid) VALUES ('refs/heads/x', ?, NULL)",
        A,
      );
      s.exec("UPDATE refs SET oid = ?", B);
    });
  });

  it("a migration that rebuilds a table the snapshot holds drops it: its rowids may be others now (rev-wire)", async () => {
    const r = await repository("private");
    await sql(r.repoId, (s) => {
      for (const n of ["a", "b", "c"])
        s.exec(
          "INSERT INTO refs (name, oid, peeled) VALUES (?, ?, NULL)",
          "refs/heads/" + n,
          A,
        );
      s.exec("DELETE FROM refs WHERE name = 'refs/heads/a'");
    });
    const m = await body<Manifest>(await call(r.name, "POST", ""), 201);
    // The copy renumbers: b and c take rowids 1 and 2, where the moment had 2 and 3.
    const rebuilt: Migration = {
      aspect: "later",
      version: 1,
      name: "rebuilt",
      sql:
        "CREATE TABLE refs_new (name TEXT PRIMARY KEY, oid TEXT NOT NULL, peeled TEXT);" +
        "INSERT INTO refs_new (name, oid, peeled) SELECT name, oid, peeled FROM refs ORDER BY rowid;" +
        "DROP TABLE refs; ALTER TABLE refs_new RENAME TO refs;",
    };
    await runInDurableObject(
      domain(r.repoId),
      (_: RepoDomain, state: DurableObjectState) => {
        ExportOps.migrate(state.storage, [...MIGRATIONS, rebuilt]);
      },
    );
    expect((await call(r.name, "GET", "/" + m.id)).status).toBe(404);
    expect(
      await sql(r.repoId, (s) =>
        s
          .exec(
            "SELECT name FROM sqlite_master WHERE name LIKE '\\_x\\_%' ESCAPE '\\'",
          )
          .toArray(),
      ),
    ).toEqual([]);
  });

  it("a rebuild that renames the table away first drops the snapshot, even with the old one left: its triggers went with it", async () => {
    const r = await repository("private");
    const m = await body<Manifest>(await call(r.name, "POST", ""), 201);
    const away: Migration = {
      aspect: "later",
      version: 1,
      name: "away",
      sql:
        "ALTER TABLE refs RENAME TO refs_old;" +
        "CREATE TABLE refs (name TEXT PRIMARY KEY, oid TEXT NOT NULL, peeled TEXT);" +
        "INSERT INTO refs (name, oid, peeled) SELECT name, oid, peeled FROM refs_old;",
    };
    await runInDurableObject(
      domain(r.repoId),
      (_: RepoDomain, state: DurableObjectState) => {
        ExportOps.migrate(state.storage, [...MIGRATIONS, away]);
      },
    );
    expect((await call(r.name, "GET", "/" + m.id)).status).toBe(404);
  });

  it("a snapshot whose triggers copy `*` (older code) is dropped before migrating", async () => {
    const r = await repository("private");
    const m = await body<Manifest>(await call(r.name, "POST", ""), 201);
    await sql(r.repoId, (s) => {
      s.exec('DROP TRIGGER "_x_u_refs"');
      s.exec(
        'CREATE TRIGGER "_x_u_refs" BEFORE UPDATE ON refs BEGIN INSERT INTO "_x_o_refs" SELECT rowid, * FROM refs WHERE rowid = OLD.rowid; END',
      );
    });
    const later: Migration = {
      aspect: "later",
      version: 1,
      name: "later",
      sql: "ALTER TABLE refs ADD COLUMN later INTEGER; UPDATE refs SET later = 1;",
    };
    await runInDurableObject(
      domain(r.repoId),
      (_: RepoDomain, state: DurableObjectState) => {
        ExportOps.migrate(state.storage, [...MIGRATIONS, later]);
      },
    );
    expect((await call(r.name, "GET", "/" + m.id)).status).toBe(404);
    // A snapshot under the current migrations is kept by a wake.
    const kept = await body<Manifest>(await call(r.name, "POST", ""), 201);
    await runInDurableObject(domain(r.repoId), (instance: RepoDomain) => {
      instance.context = undefined;
      instance.initContext();
    });
    expect((await call(r.name, "GET", "/" + kept.id)).status).toBe(200);
  });

  it("pages a large table whole, each page valid JSON, cut by rows and by bytes, with writes going on (r112, 2026-12-17)", async () => {
    const r = await repository("private");
    const ROWS = 12_000;
    const oid = (i: number): string => i.toString(16).padStart(40, "0");
    // Half small rows, half carrying ~2 KB of text that JSON has to escape: quotes, backslashes, control
    // characters, multi-byte and astral characters, so pages are cut by PAGE_BYTES as well as PAGE_ROWS.
    const awkward = '"\\\n\t\u0000é漢字🙂,null,'.repeat(80);
    await sql(r.repoId, (s) => {
      for (let i = 1; i <= ROWS; i++)
        s.exec(
          "INSERT INTO commit_pushes (oid, agent_id, seq, at, session, ref, act) VALUES (?, ?, ?, ?, ?, ?, 0)",
          oid(i),
          i % 3 === 0 ? null : i,
          i,
          i * 1000,
          i % 2 === 0 ? null : "a" + String(i),
          i > ROWS / 2 ? awkward + String(i) : null,
        );
    });
    const m = await body<Manifest>(await call(r.name, "POST", ""), 201);
    expect(m.tables.find((t) => t.name === "commit_pushes")?.rows).toBe(ROWS);
    // After the moment: a change to a row ahead of every page, one removed, one added.
    await sql(r.repoId, (s) => {
      s.exec(
        "UPDATE commit_pushes SET session = 'changed' WHERE oid = ?",
        oid(ROWS - 1),
      );
      s.exec("DELETE FROM commit_pushes WHERE oid = ?", oid(ROWS - 2));
      s.exec(
        "INSERT INTO commit_pushes (oid, seq, at, act) VALUES (?, 0, 0, 0)",
        oid(ROWS + 1),
      );
    });
    type Page = { columns: string[]; rows: unknown[][]; next: number | null };
    const seen: string[] = [];
    let pages = 0;
    let after: number | null = 0;
    while (after !== null) {
      const res = await call(
        r.name,
        "GET",
        `/${m.id}/tables/commit_pushes?after=${String(after)}`,
      );
      expect(res.status).toBe(200);
      const text = await res.text();
      // Parsed from the bytes as served, not through res.json().
      const page = JSON.parse(text) as Page;
      expect(page.rows.length).toBeGreaterThan(0);
      for (const row of page.rows) seen.push(String(row[0]));
      if (page.next !== null) expect(page.next).toBeGreaterThan(after);
      after = page.next;
      pages++;
    }
    // Every row of the moment once, in order, as it was: none added after it, the changed and removed ones whole.
    expect(seen).toEqual(Array.from({ length: ROWS }, (_, i) => oid(i + 1)));
    expect(pages).toBeGreaterThan(Math.ceil(ROWS / 5000));
  });

  it("serves every row it counts, in every table: a migration's row at 0 too, which acts has", async () => {
    const r = await repository("private");
    const m = await body<Manifest>(await call(r.name, "POST", ""), 201);
    const served: Record<string, number> = {};
    for (const t of m.tables) {
      let after: number | null = 0;
      served[t.name] = 0;
      while (after !== null) {
        const page: { rows: unknown[][]; next: number | null } = await body(
          await call(
            r.name,
            "GET",
            `/${m.id}/tables/${t.name}?after=${String(after)}`,
          ),
        );
        served[t.name] = (served[t.name] ?? 0) + page.rows.length;
        after = page.next;
      }
    }
    expect(served).toEqual(
      Object.fromEntries(m.tables.map((t) => [t.name, t.rows])),
    );
    expect(served["acts"]).toBeGreaterThan(0);
  });

  it("counts in people only ids an account can have: every one counted is served (plain-actions, 2026-12-17)", async () => {
    const r = await repository("private");
    await sql(r.repoId, (s) => {
      s.exec(
        "INSERT INTO watches (account_id, watch_id, ref, paths, created_at, updated_at) VALUES (-5, 'w1', 'main', '[]', 1, 1)",
      );
    });
    const m = await body<Manifest>(await call(r.name, "POST", ""), 201);
    const people = m.tables.find((t) => t.name === "people");
    const served = await body<{ rows: unknown[][] }>(
      await call(r.name, "GET", `/${m.id}/tables/people`),
    );
    expect(served.rows.length).toBe(people?.rows);
    expect(served.rows.map((row) => row[0])).not.toContain(-5);
  });

  it("holds a snapshot while its client reads, and drops it HOLD_MS after the last read: a dead client frees the repository", async () => {
    const r = await repository("private");
    const m = await body<Manifest>(await call(r.name, "POST", ""), 201);
    const until = (): Promise<number | undefined> =>
      sql(
        r.repoId,
        (s) =>
          s
            .exec<{ u: number }>(
              "SELECT until AS u FROM exports WHERE export_id = ?",
              m.id,
            )
            .toArray()
            .at(0)?.u,
      );
    const expireNow = (): Promise<void> =>
      runInDurableObject(domain(r.repoId), (instance: RepoDomain) => {
        const context = instance.initContext();
        if (context === undefined) throw new Error("no repository");
        ExportOps.expire(context, m.id);
      });
    const waiting = (): Promise<number[]> =>
      sql(r.repoId, (s) =>
        s
          .exec<{ at: number }>(
            "SELECT scheduled AS at FROM actor_queue WHERE type = 'export/expire' ORDER BY scheduled",
          )
          .toArray()
          .map((q) => q.at),
      );
    // A start holds it HOLD_MS, not a day, with one expire waiting at its end.
    const started = (await until()) ?? 0;
    expect(started - Date.now()).toBeLessThanOrEqual(HOLD_MS);
    expect(started - Date.now()).toBeGreaterThan(HOLD_MS - 60_000);
    expect(await waiting()).toEqual([started]);
    // A read holds it again: the manifest (which every object read starts with), a page.
    await sql(r.repoId, (s) =>
      s.exec("UPDATE exports SET until = ? WHERE export_id = ?", 1, m.id),
    );
    expect((await call(r.name, "GET", "/" + m.id)).status).toBe(200);
    const read = (await until()) ?? 0;
    expect(read).toBeGreaterThan(Date.now() + HOLD_MS - 60_000);
    await sql(r.repoId, (s) =>
      s.exec("UPDATE exports SET until = ? WHERE export_id = ?", 1, m.id),
    );
    expect(
      (await call(r.name, "GET", `/${m.id}/tables/refs?after=0`)).status,
    ).toBe(200);
    expect((await until()) ?? 0).toBeGreaterThan(Date.now() + HOLD_MS - 60_000);
    // The expire at a hold that a read moved on keeps it, and looks again at the new end.
    await sql(r.repoId, (s) => s.exec("DELETE FROM actor_queue"));
    await expireNow();
    const held = (await until()) ?? 0;
    expect(await waiting()).toEqual([held]);
    // Its client stops reading: past its hold, the expire drops it, and the repository's writes
    // go on whatever a deploy did to its tables meanwhile.
    await sql(r.repoId, (s) =>
      s.exec("UPDATE exports SET until = ? WHERE export_id = ?", 1, m.id),
    );
    await expireNow();
    expect(await until()).toBeUndefined();
    expect(
      await sql(r.repoId, (s) => {
        s.exec("ALTER TABLE repo ADD COLUMN later INTEGER");
        s.exec("UPDATE repo SET pushed_at = 3");
        return s
          .exec(
            "SELECT name FROM sqlite_master WHERE name LIKE '\\_x\\_%' ESCAPE '\\'",
          )
          .toArray();
      }),
    ).toEqual([]);
    expect((await call(r.name, "GET", "/" + m.id)).status).toBe(404);
  });

  it("lists and serves its objects by path, and no path outside them (B-4, B-5)", async () => {
    const r = await repository("private");
    const key = "r" + String(r.repoId);
    await sql(r.repoId, (s) => {
      s.exec(
        "INSERT INTO packs (key, objects, bytes, agent, at) VALUES (?, 1, 4, 'git/2.50', 1)",
        key + "/1-x.pack",
      );
    });
    await env.packs.put("packs/" + key + "/1-x.pack", "PACK");
    await env.packs.put("ci/" + key + "/logs/5", "a log");
    await env.packs.put("ci/" + key + "/logs-zip/5/1", "derived");
    const m = await body<Manifest>(await call(r.name, "POST", ""), 201);
    expect(
      await body(await call(r.name, "GET", `/${m.id}/objects?prefix=0`)),
    ).toEqual({
      objects: [{ path: "ci/{key}/logs/5", size: 5 }],
      cursor: null,
    });
    expect(
      await body(await call(r.name, "GET", `/${m.id}/objects?prefix=1`)),
    ).toEqual({ objects: [], cursor: null });
    expect(
      (await call(r.name, "GET", `/${m.id}/objects?prefix=2`)).status,
    ).toBe(400);
    const object = (path: string): Promise<Response> =>
      call(r.name, "GET", `/${m.id}/object?path=${encodeURIComponent(path)}`);
    expect(await (await object("packs/{key}/1-x.pack")).text()).toBe("PACK");
    expect(await (await object("ci/{key}/logs/5")).text()).toBe("a log");
    for (const outside of [
      "packs/{key}/other.pack",
      "ci/{key}/logs/",
      "ci/{key}/logs/../../r1/logs/5",
      "ci/{key}/logs//5",
      "ci/{key}/logs-zip/5/1",
      "packs/r1/1-x.pack",
    ])
      expect((await object(outside)).status, outside).toBe(400);
    expect((await object("ci/{key}/logs/6")).status).toBe(404);
  });

  it("is the repository's admins' alone (B-1)", async () => {
    const r = await repository("private");
    expect((await call(r.name, "POST", "", OTHER)).status).toBe(404);
    // Public: someone who reads it isn't told the admin's routes are there.
    const pub = await repository("public");
    expect((await call(pub.name, "POST", "", OTHER)).status).toBe(404);
    const m = await body<Manifest>(await call(pub.name, "POST", ""), 201);
    expect((await call(pub.name, "GET", "/" + m.id, OTHER)).status).toBe(404);
    expect(
      (await call(pub.name, "GET", `/${m.id}/tables/refs`, OTHER)).status,
    ).toBe(404);
    expect(
      (await call(pub.name, "GET", `/${m.id}/objects?prefix=0`, OTHER)).status,
    ).toBe(404);
  });

  it("takes a site administrator's export and restore on S(api, admin), with no role here; that claim on a seal isn't this door", async () => {
    // api has asked auth that OTHER is a site administrator; OTHER holds no role on either.
    const forAdmin = await testSeal({
      iss: "api",
      key: TEST_KEYS.apiPrivate,
      sub: { kind: "service", purpose: "admin", for: OTHER_ID },
    });
    const as = (claim: string, extra: Record<string, string> = {}) => ({
      authorization: "Bearer " + claim,
      ...extra,
    });
    const src = await repository("private");
    const m = await body<Manifest>(
      await handleRepoService(
        new Request("https://repo/export/acme/" + src.name, {
          method: "POST",
          headers: as(forAdmin),
        }),
        env,
      ),
      201,
    );
    const into = await repository("private");
    const bytes = new TextEncoder().encode(JSON.stringify({ manifest: m }));
    const restoreAt = (claim: string) =>
      handleRepoService(
        new Request("https://repo/restore/acme/" + into.name, {
          method: "POST",
          headers: as(claim, { "content-length": String(bytes.length) }),
          body: bytes,
        }),
        env,
      );
    // The restore takes only the instance's own claim: the administrator's "admin" is refused on it.
    const adminOnRestore = await restoreAt(forAdmin);
    expect(adminOnRestore.status).toBe(403);
    await adminOnRestore.body?.cancel();
    const begun = await restoreAt(await restoreClaim(OTHER_ID));
    expect(begun.status, await begun.clone().text()).toBe(201);
    // The same purpose acting on someone's seal decides nothing for them: refused, not their role.
    const onSeal = await testSeal({
      iss: "api",
      key: TEST_KEYS.apiPrivate,
      sub: {
        kind: "service",
        purpose: "admin",
        on: await testSeal({
          iss: "auth",
          key: TEST_KEYS.authPrivate,
          sub: OTHER,
        }),
      },
    });
    const refused = await handleRepoService(
      new Request("https://repo/export/acme/" + src.name, {
        method: "POST",
        headers: as(onSeal),
      }),
      env,
    );
    expect(refused.status).toBe(403);
  });
});

describe("a table the classification doesn't name", () => {
  it("goes along in the operator's export as it was, marked, and a restore leaves it in the copy", async () => {
    const forAdmin = await testSeal({
      iss: "api",
      key: TEST_KEYS.apiPrivate,
      sub: { kind: "service", purpose: "admin", for: OTHER_ID },
    });
    const forRestore = await restoreClaim(OTHER_ID);
    const asAdmin = (method: string, path: string, value?: unknown) => {
      const bytes =
        value === undefined
          ? undefined
          : new TextEncoder().encode(JSON.stringify(value));
      return handleRepoService(
        new Request("https://repo" + path, {
          method,
          headers: {
            authorization:
              "Bearer " +
              (path.startsWith("/restore/") ? forRestore : forAdmin),
            ...(bytes === undefined
              ? {}
              : { "content-length": String(bytes.length) }),
          },
          ...(bytes === undefined ? {} : { body: bytes }),
        }),
        env,
      );
    };
    const src = await repository("private");
    await sql(src.repoId, (s) => {
      s.exec("CREATE TABLE stray_notes (id INTEGER PRIMARY KEY, note TEXT)");
      s.exec("INSERT INTO stray_notes VALUES (0, 'z'), (1, 'a'), (2, 'b')");
      s.exec(
        "CREATE TABLE stray_links (a TEXT PRIMARY KEY, b TEXT) WITHOUT ROWID",
      );
      s.exec("INSERT INTO stray_links VALUES ('k', 'v')");
      s.exec("CREATE VIRTUAL TABLE stray_fts USING fts5(body)");
      s.exec("INSERT INTO stray_fts (body) VALUES ('words')");
    });
    const at = "/export/acme/" + src.name;
    const m = await body<Manifest>(await asAdmin("POST", at), 201);
    const marked = m.tables.filter((t) => t.unknown === true);
    expect(marked.map((t) => [t.name, t.rows, t.ids])).toEqual([
      ["stray_links", 1, {}],
      ["stray_notes", 3, {}],
    ]);
    // The search index and the tables SQLite keeps it in: left out, and named.
    expect(Object.keys(m.unlisted)).toContain("stray_fts");
    expect(
      Object.keys(m.unlisted).every((t) => t.startsWith("stray_fts")),
    ).toBe(true);
    // Writes go on, the index's too, and the page is the moment's.
    await sql(src.repoId, (s) => {
      s.exec("UPDATE stray_notes SET note = 'changed' WHERE id = 1");
      s.exec("DELETE FROM stray_notes WHERE id = 2");
      s.exec("INSERT INTO stray_notes VALUES (3, 'later')");
      s.exec("INSERT INTO stray_fts (body) VALUES ('more')");
    });
    const rows = async (t: string) =>
      (
        await body<{ rows: unknown[][] }>(
          await asAdmin("GET", `${at}/${m.id}/tables/${t}`),
        )
      ).rows;
    expect(await rows("stray_notes")).toEqual([
      [0, "z"],
      [1, "a"],
      [2, "b"],
    ]);
    expect(await rows("stray_links")).toEqual([["k", "v"]]);
    // The restore takes the manifest, has no place for the marked rows, and commits the rest.
    const into = await repository("private");
    const to = "/restore/acme/" + into.name;
    const { id } = await body<{ id: string }>(
      await asAdmin("POST", to, { manifest: m }),
      201,
    );
    expect(
      (
        await asAdmin("POST", `${to}/${id}/tables/stray_notes`, {
          columns: ["id", "note"],
          rows: [[0, "z"]],
        })
      ).status,
    ).toBe(404);
    for (const t of m.tables.filter((x) => x.unknown !== true)) {
      const page = await rows(t.name);
      if (page.length > 0)
        await body(
          await asAdmin("POST", `${to}/${id}/tables/${t.name}`, {
            columns: t.columns,
            rows: page,
          }),
        );
    }
    const done = await asAdmin("POST", `${to}/${id}/commit`);
    expect(done.status, await done.clone().text()).toBe(200);
  });
});

describe("restore", () => {
  /** Inboxes no account has, so what's sent to one is held: the target's item, and the source's. */
  const OWED_TO = 990_001;
  const UNSENT = JSON.stringify([
    { to: 990_002, item: { type: "inbox/delivery", n: 2 } },
  ]);

  it("restores an export into an empty repository, its ids this instance's (B-6, B-7, B-8)", async () => {
    const src = await repository("private");
    const srcKey = "r" + String(src.repoId);
    await sql(src.repoId, (s) => {
      s.exec(
        "INSERT INTO refs (name, oid, peeled) VALUES ('refs/heads/main', ?, NULL)",
        A,
      );
      s.exec(
        `INSERT INTO watches (account_id, watch_id, ref, paths, created_at, updated_at) VALUES (?, 'w1', 'main', '["src/**"]', 1, 1)`,
        OWNER_ID,
      );
      // What derived tables are built again from: an open pull approved and then commented on, a
      // closed one, a check run again and a job that never ended, a status posted twice.
      for (const [n, state] of [
        [1, "open"],
        [2, "closed"],
      ] as const) {
        s.exec(
          "INSERT INTO issue_numbers (number, kind, at) VALUES (?, 'pull', 1)",
          n,
        );
        s.exec(
          "INSERT INTO issues (number, is_pull, title, author_id, author_relation, state, created_at, updated_at) VALUES (?, 1, 't', ?, 'OWNER', ?, 1, 1)",
          n,
          OWNER_ID,
          state,
        );
        s.exec(
          "INSERT INTO pulls (number, head_ref, head_oid, head_repo_id, base_ref, base_oid, act) VALUES (?, 'refs/heads/x', ?, ?, 'refs/heads/main', ?, 0)",
          n,
          A,
          src.repoId,
          A,
        );
      }
      for (const [id, state] of [
        [1, "APPROVED"],
        [2, "COMMENTED"],
      ] as const)
        s.exec(
          "INSERT INTO reviews (review_id, number, author_id, author_relation, state, revision, commit_oid, submitted_at, updated_at, act) VALUES (?, 1, ?, 'OWNER', ?, 1, ?, 1, 1, 0)",
          id,
          OWNER_ID,
          state,
          A,
        );
      s.exec(
        "INSERT INTO ci_suites (suite_id, head_oid, creator_id, created_at, updated_at) VALUES (1, ?, ?, 1, 1)",
        A,
        OWNER_ID,
      );
      for (const [id, name, kind, status, conclusion] of [
        [1, "test", "check", "completed", "failure"],
        [2, "test", "check", "completed", "success"],
        [3, "build", "job", "in_progress", null],
      ] as const)
        s.exec(
          "INSERT INTO ci_checks (check_id, kind, suite_id, head_oid, name, status, conclusion, creator_id, created_at, updated_at) VALUES (?, ?, 1, ?, ?, ?, ?, ?, 1, 1)",
          id,
          kind,
          A,
          name,
          status,
          conclusion,
          OWNER_ID,
        );
      for (const state of ["success", "failure"])
        s.exec(
          "INSERT INTO ci_statuses (oid, context, state, creator_id, created_at) VALUES (?, 'lint', ?, ?, 1)",
          A,
          state,
          OWNER_ID,
        );
      s.exec(
        "INSERT INTO packs (key, objects, bytes, agent, at, merged) VALUES (?, 1, 4, 'git/2.50', 1, ?)",
        srcKey + "/1-x.pack",
        srcKey + "/0-old.pack",
      );
      // Two more homes that aren't here: both become the ghost, and both said a first status.
      for (const home of [OWNER_ID, 900_001, 900_002])
        s.exec(
          "INSERT INTO said (home_id, status_id, agent_id, at, text, issue_number) VALUES (?, 1, ?, 1, ?, 7)",
          home,
          home,
          "From " + String(home),
        );
      // An event the source hasn't sent yet: its own to send, so no export carries it.
      s.exec(
        "INSERT INTO repo_events (type, subject_kind, subject_id, payload, at, tenant_id, epoch, sends) VALUES ('stream.put', 'repo', '1', '{}', 1, ?, 3, ?)",
        OWNER_ID,
        UNSENT,
      );
      s.exec(
        "UPDATE repo SET description = 'restored', default_branch = 'trunk'",
      );
    });
    await env.packs.put("packs/" + srcKey + "/1-x.pack", "PACK");
    const m = await body<Manifest>(await call(src.name, "POST", ""), 201);
    expect(m.packs.map((p) => p.key)).toEqual(["{key}/1-x.pack"]);
    type Page = { columns: string[]; rows: unknown[][]; next: number | null };
    const pages = new Map<string, Page>();
    for (const t of m.tables)
      pages.set(
        t.name,
        await body<Page>(
          await call(src.name, "GET", `/${m.id}/tables/${t.name}`),
        ),
      );
    expect((await call(src.name, "DELETE", "/" + m.id)).status).toBe(204);
    const log = pages.get("repo_events");
    const sendsAt = log?.columns.indexOf("sends") ?? -1;
    expect(sendsAt).toBeGreaterThanOrEqual(0);
    expect(log?.rows.length).toBeGreaterThan(0);
    expect(log?.rows.filter((r) => r[sendsAt] !== null)).toEqual([]);
    // As an export made before that was left out had it.
    for (const r of log?.rows ?? []) r[sendsAt] = UNSENT;

    const dst = await repository("private");
    const dstKey = "r" + String(dst.repoId);
    const reserved = await payer(dst.repoId);
    // B-6: a manifest of another format, or not one, is refused before anything is staged.
    expect(
      (await restore(dst.name, "POST", "", { manifest: { ...m, format: 1 } }))
        .status,
    ).toBe(400);
    expect((await restore(dst.name, "POST", "", { manifest: [] })).status).toBe(
      400,
    );
    expect(
      (
        await restore(dst.name, "POST", "", {
          manifest: { ...m, migrations: [...m.migrations, "later/1"] },
        })
      ).status,
    ).toBe(409);
    // A repository administrator's own seal restores nothing: refused, with the export claim too.
    const onOwn = await handleRepoService(
      new Request("https://repo/restore/acme/" + dst.name, {
        method: "POST",
        headers: { authorization: "Bearer " + (await exportClaim(OTHER)) },
        body: JSON.stringify({ manifest: m }),
      }),
      env,
    );
    expect(onOwn.status).toBe(403);
    await onOwn.body?.cancel();
    const { id } = await body<{ id: string }>(
      await restore(dst.name, "POST", "", { manifest: m }),
      201,
    );
    // B-7: a page is {columns, rows}.
    expect(
      (
        await restore(dst.name, "POST", `/${id}/tables/refs`, {
          columns: "name",
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await restore(dst.name, "POST", `/${id}/tables/stored`, {
          columns: [],
          rows: [],
        })
      ).status,
    ).toBe(404);
    for (const t of m.tables) {
      const p = pages.get(t.name);
      if (p === undefined || p.rows.length === 0) continue;
      await body(
        await restore(
          dst.name,
          "POST",
          `/${id}/tables/${encodeURIComponent(t.name)}`,
          {
            columns: p.columns,
            rows: p.rows,
          },
        ),
      );
    }
    // B-8: an object whole, at a path the export lists; no other path.
    const pack = new TextEncoder().encode("PACK");
    expect(
      await body(
        await restore(
          dst.name,
          "PUT",
          `/${id}/object?path=${encodeURIComponent("packs/{key}/1-x.pack")}`,
          pack,
        ),
      ),
    ).toEqual({ path: "packs/{key}/1-x.pack", size: 4 });
    expect(
      (
        await restore(
          dst.name,
          "PUT",
          `/${id}/object?path=${encodeURIComponent("packs/r1/1-x.pack")}`,
          pack,
        )
      ).status,
    ).toBe(400);
    // What this repository itself still owes when the restore replaces its log.
    const owed = await sql(
      dst.repoId,
      (s) =>
        s
          .exec<{ seq: number }>(
            "INSERT INTO repo_events (type, subject_kind, subject_id, payload, at, tenant_id, sends) VALUES ('stream.put', 'repo', '1', '{}', 1, ?, ?) RETURNING seq",
            OWNER_ID,
            JSON.stringify([
              { to: OWED_TO, item: { type: "inbox/delivery", n: 1 } },
            ]),
          )
          .one().seq,
    );
    // A site administrator's, so the log it leaves must name them: it replaces the repository's own.
    const done = await body<{ rows: number }>(
      await handleRepoService(
        new Request(`https://repo/restore/acme/${dst.name}/${id}/commit`, {
          method: "POST",
          headers: {
            authorization: "Bearer " + (await restoreClaim(OTHER_ID)),
          },
        }),
        env,
      ),
    );
    expect(done.rows).toBeGreaterThan(0);
    // A scan due at once: no reachable set came with it, so reads by id wait on the first one here.
    const due = await sql(dst.repoId, (s) => PacksSql.selectWork(s, "reclaim"));
    expect(due).toBeLessThanOrEqual(Date.now());
    // The bytes it stored, reserved at the payer before the rows went live.
    expect(reserved).toEqual([4]);
    expect(
      await (await env.packs.get("packs/" + dstKey + "/1-x.pack"))?.text(),
    ).toBe("PACK");
    // Its own is held to send; the source's is nobody's.
    expect(
      await sql(dst.repoId, (s) => ({
        held: s
          .exec(
            "SELECT dest, seq, item FROM stream_held WHERE dest LIKE 'inbox:9900%' ORDER BY dest",
          )
          .toArray(),
        unsent: s
          .exec("SELECT seq FROM repo_events WHERE sends = ?", UNSENT)
          .toArray(),
        climbs: s
          .exec<{ seq: number }>("SELECT MAX(seq) AS seq FROM repo_events")
          .one().seq,
      })),
    ).toEqual({
      held: [
        {
          dest: "inbox:" + String(OWED_TO),
          seq: owed * 1024,
          item: JSON.stringify({ type: "inbox/delivery", n: 1 }),
        },
      ],
      unsent: [],
      climbs: expect.toSatisfy((n: number) => n > owed) as number,
    });
    const after = await sql(dst.repoId, (s) => ({
      refs: s.exec("SELECT name, oid FROM refs").toArray(),
      watches: s.exec("SELECT account_id FROM watches").toArray(),
      packs: s.exec("SELECT key, merged FROM packs").toArray(),
      said: s
        .exec("SELECT home_id, status_id, text FROM said ORDER BY seq")
        .toArray(),
      repo: s
        .exec("SELECT repo_id, name, description, default_branch FROM repo")
        .toArray(),
      checks: s
        .exec("SELECT name, check_id, rank FROM ci_check_latest ORDER BY name")
        .toArray(),
      statuses: s
        .exec("SELECT context, status_id, rank FROM ci_status_latest")
        .toArray(),
      verdicts: s
        .exec("SELECT number, review_id FROM review_verdicts")
        .toArray(),
      open: s.exec("SELECT number, base_ref FROM merge_open").toArray(),
      globs: s.exec("SELECT ref, glob, watch_id FROM watch_globs").toArray(),
      edited: s
        .exec(
          "SELECT actor_id, json_extract(payload, '$.restore') AS restore FROM repo_events WHERE type = 'repo.edited'",
        )
        .toArray(),
      staging: s
        .exec(
          "SELECT name FROM sqlite_master WHERE name LIKE '\\_r\\_%' ESCAPE '\\'",
        )
        .toArray(),
    }));
    expect(after).toEqual({
      refs: [{ name: "refs/heads/main", oid: A }],
      // acme is acme here too: the login resolved to its id.
      watches: [{ account_id: OWNER_ID }],
      // Each kept, under a number no home gives: the next status 1 said here is a new one.
      said: [OWNER_ID, 900_001, 900_002].map((home, n) => ({
        home_id: home === OWNER_ID ? OWNER_ID : 0,
        status_id: Said.RESTORED + n + 1,
        text: "From " + String(home),
      })),
      packs: [{ key: dstKey + "/1-x.pack", merged: dstKey + "/0-old.pack" }],
      repo: [
        {
          repo_id: dst.repoId,
          name: dst.name,
          description: "restored",
          default_branch: "trunk",
        },
      ],
      // Built again, as no export carries them. The job that never ended ends cancelled: failing.
      checks: [
        { name: "build", check_id: 3, rank: 0 },
        { name: "test", check_id: 2, rank: 2 },
      ],
      statuses: [{ context: "lint", status_id: 2, rank: 0 }],
      // The approval stands under the later remark, as the review's own write keeps it.
      verdicts: [{ number: 1, review_id: 1 }],
      open: [{ number: 1, base_ref: "refs/heads/main" }],
      globs: [{ ref: "main", glob: "src/**", watch_id: "w1" }],
      edited: [{ actor_id: OTHER_ID, restore: 1 }],
      staging: [],
    });
    // Exported again, the ghost a login it didn't have became (said's home) is no one in people:
    // every row the snapshot counts is one a page serves (sh-sysdog's drill).
    const again = await body<Manifest>(await call(dst.name, "POST", ""), 201);
    const people = again.tables.find((t) => t.name === "people");
    const served = await body<{ rows: unknown[][] }>(
      await call(dst.name, "GET", `/${again.id}/tables/people`),
    );
    expect(served.rows.length).toBe(people?.rows);
    expect(served.rows.map((r) => r[0])).not.toContain(0);
    expect((await call(dst.name, "DELETE", "/" + again.id)).status).toBe(204);
    // The restore is done; a second commit, or one into a repository now not empty, is refused.
    expect((await restore(dst.name, "POST", `/${id}/commit`)).status).toBe(404);
    expect((await restore(dst.name, "POST", "", { manifest: m })).status).toBe(
      409,
    );
  });

  it("keeps a wiki turned off in the export off, and the repository's own ties to a wiki whatever the export's were (program#395)", async () => {
    const src = await repository("private");
    await sql(src.repoId, (s) => {
      // Ids of the instance it came from: here they could be anyone's repositories.
      s.exec(
        "UPDATE repo SET wiki_id = 4242, settings = json_set(settings, '$.hasWiki', json('false'))",
      );
    });
    const m = await body<Manifest>(await call(src.name, "POST", ""), 201);
    expect(m.migrations).toContain("wiki/1");
    type Page = { columns: string[]; rows: unknown[][] };
    const pages = new Map<string, Page>();
    for (const { name } of m.tables)
      pages.set(
        name,
        await body<Page>(
          await call(src.name, "GET", `/${m.id}/tables/${name}`),
        ),
      );
    const repo = pages.get("repo");
    const of = repo?.columns.indexOf("wiki_of") ?? -1;
    if (repo?.rows[0] === undefined || of < 0) throw new Error("no wiki_of");
    repo.rows[0][of] = 4343;
    /** Restored as the export has it, or as one taken before wikis would have it. */
    const into = async (older: boolean): Promise<unknown> => {
      const dst = await repository("private");
      await payer(dst.repoId);
      const { id } = await body<{ id: string }>(
        await restore(dst.name, "POST", "", {
          manifest: older
            ? { ...m, migrations: m.migrations.filter((k) => k !== "wiki/1") }
            : m,
        }),
        201,
      );
      for (const [table, p] of pages) {
        if (p.rows.length === 0) continue;
        const keep = p.columns.map(
          (c) => !(older && table === "repo" && c.startsWith("wiki_")),
        );
        await body(
          await restore(dst.name, "POST", `/${id}/tables/${table}`, {
            columns: p.columns.filter((_, i) => keep[i] === true),
            rows: p.rows.map((r) => r.filter((_, i) => keep[i] === true)),
          }),
        );
      }
      await body(await restore(dst.name, "POST", `/${id}/commit`));
      return await sql(dst.repoId, (s) =>
        s
          .exec(
            "SELECT wiki_id, wiki_of, json_extract(settings, '$.hasWiki') AS hasWiki FROM repo",
          )
          .one(),
      );
    };
    expect(await into(false)).toEqual({
      wiki_id: null,
      wiki_of: null,
      hasWiki: 0,
    });
    // Before wikis every repository was stored with it off, chosen by nobody: on, as wiki/1 has it.
    expect(await into(true)).toEqual({
      wiki_id: null,
      wiki_of: null,
      hasWiki: 1,
    });
  });

  it("makes a repository's wiki for an administrator's restore, archived or with its wiki off too, and the wiki keeps following its repository (program#395)", async () => {
    const forAdmin = await testSeal({
      iss: "api",
      key: TEST_KEYS.apiPrivate,
      sub: { kind: "service", purpose: "admin", for: OTHER_ID },
    });
    const post = (repoId: number, path: string, token: string) =>
      domain(repoId).fetch("https://repo" + path, {
        method: "POST",
        headers: {
          authorization: "Bearer " + token,
          "content-type": "application/json",
        },
        body: "{}",
      });
    // As its own restore left it: archived, its wiki turned off.
    const parent = await repository("private");
    await payer(parent.repoId);
    await sql(parent.repoId, (s) => {
      s.exec(
        "UPDATE repo SET settings = json_set(settings, '$.archived', json('true'), '$.hasWiki', json('false'))",
      );
    });
    await runInDurableObject(domain(parent.repoId), (r: RepoDomain) => {
      r.context = undefined;
    });
    // Nobody else makes one there: not its owner, nor the administrator on their own seal.
    for (const [who, status] of [
      [OWNER, 403],
      [OTHER, 404],
    ] as const) {
      const token = await testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: who,
      });
      const refused = await post(parent.repoId, "/wiki", token);
      expect([who.login, refused.status]).toEqual([who.login, status]);
      await refused.body?.cancel();
    }
    const made = await body<{ wikiId: number; name: string; created: boolean }>(
      await post(parent.repoId, "/wiki", forAdmin),
    );
    expect(made).toMatchObject({ name: parent.name + ".wiki", created: true });
    // The directory numbered it, after its highest id.
    next = made.wikiId + 1;
    expect(await body(await post(parent.repoId, "/wiki", forAdmin))).toEqual({
      ...made,
      created: false,
    });
    // The claim makes the wiki and restores it; it writes no page.
    const page = await post(made.wikiId, "/wiki/pages", forAdmin);
    expect(page.status).toBe(401);
    await page.body?.cancel();

    const row = (repoId: number) =>
      sql(repoId, (s) =>
        s
          .exec(
            "SELECT name, visibility, description, wiki_of, " +
              "json_extract(settings, '$.archived') AS archived, json_extract(settings, '$.hasWiki') AS hasWiki FROM repo",
          )
          .one(),
      );
    // The sync its make queued.
    await runInDurableObject(
      domain(parent.repoId),
      async (r: RepoDomain, state: DurableObjectState) => {
        state.storage.sql.exec(
          "UPDATE actor_queue SET scheduled = 0, heldUntil = NULL WHERE type = 'wiki/sync'",
        );
        await r.alarm();
      },
    );
    const follows = {
      name: parent.name + ".wiki",
      visibility: "private",
      wiki_of: parent.repoId,
      archived: 1,
      hasWiki: 0,
    };
    expect(await row(made.wikiId)).toMatchObject(follows);

    // An export that says otherwise: public, not archived, its wiki on.
    const src = await repository("public");
    await sql(src.repoId, (s) => {
      s.exec("UPDATE repo SET description = 'the wiki'");
      s.exec(
        "INSERT INTO refs (name, oid, peeled) VALUES ('refs/heads/main', ?, NULL)",
        A,
      );
    });
    const m = await body<Manifest>(await call(src.name, "POST", ""), 201);
    await payer(made.wikiId);
    const forRestore = await restoreClaim(OTHER_ID);
    const at = (path: string, json?: unknown) => {
      const bytes = new TextEncoder().encode(JSON.stringify(json ?? {}));
      return handleRepoService(
        new Request(`https://repo/restore/acme/${parent.name}.wiki${path}`, {
          method: "POST",
          headers: {
            authorization: "Bearer " + forRestore,
            "content-length": String(bytes.length),
          },
          body: bytes,
        }),
        env,
      );
    };
    const { id } = await body<{ id: string }>(
      await at("", { manifest: m }),
      201,
    );
    for (const { name } of m.tables) {
      const p = await body<{ columns: string[]; rows: unknown[][] }>(
        await call(src.name, "GET", `/${m.id}/tables/${name}`),
      );
      if (p.rows.length > 0)
        await body(
          await at(`/${id}/tables/${name}`, {
            columns: p.columns,
            rows: p.rows,
          }),
        );
    }
    await body(await at(`/${id}/commit`));
    // Its next request, whoever's, finds what its repository is.
    const asked = await post(made.wikiId, "/wiki/pages", forAdmin);
    expect(asked.status).toBe(401);
    await asked.body?.cancel();
    expect(await row(made.wikiId)).toEqual({
      ...follows,
      description: "the wiki",
    });
    expect(
      await sql(made.wikiId, (s) => s.exec("SELECT oid FROM refs").toArray()),
    ).toEqual([{ oid: A }]);
  });

  // One restore per case: each is an export, every table and a commit, a minute between them on a busy machine.
  describe("publishing a restored repository (program#395)", () => {
    const publish = async (name: string): Promise<number> => {
      const forAdmin = await testSeal({
        iss: "api",
        key: TEST_KEYS.apiPrivate,
        sub: { kind: "service", purpose: "admin", for: OTHER_ID },
      });
      const res = await handleRepoService(
        new Request(`https://repo/restore/acme/${name}/publish`, {
          method: "POST",
          headers: { authorization: "Bearer " + forAdmin },
        }),
        env,
      );
      await res.body?.cancel();
      return res.status;
    };
    const visibility = (repoId: number): Promise<string> =>
      sql(
        repoId,
        (s) =>
          s.exec<{ v: string }>("SELECT visibility AS v FROM repo").one().v,
      );
    /** A new private repository with an export of a `was` one restored into it. */
    const restored = async (
      was: Repo.Visibility,
      madeBy: "restore" | "owner" = "restore",
      before?: (s: SqlStorage) => void,
    ): Promise<{ name: string; repoId: number }> => {
      const src = await repository(was);
      const m = await body<Manifest>(await call(src.name, "POST", ""), 201);
      const dst = await repository(
        "private",
        madeBy === "restore" ? OTHER_ID : undefined,
      );
      await payer(dst.repoId);
      if (before !== undefined) await sql(dst.repoId, before);
      const { id } = await body<{ id: string }>(
        await restore(dst.name, "POST", "", { manifest: m }),
        201,
      );
      for (const { name } of m.tables) {
        const p = await body<{ columns: string[]; rows: unknown[][] }>(
          await call(src.name, "GET", `/${m.id}/tables/${name}`),
        );
        if (p.rows.length > 0)
          await body(
            await restore(dst.name, "POST", `/${id}/tables/${name}`, {
              columns: p.columns,
              rows: p.rows,
            }),
          );
      }
      // Not before it's committed.
      expect(await publish(dst.name)).toBe(409);
      await body(await restore(dst.name, "POST", `/${id}/commit`));
      expect(await visibility(dst.repoId)).toBe("private");
      return dst;
    };
    const edit = async (repoId: number, body_: object): Promise<void> => {
      const token = await testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: OWNER,
      });
      const res = await domain(repoId).fetch("https://repo/", {
        method: "PATCH",
        headers: {
          authorization: "Bearer " + token,
          "content-type": "application/json",
        },
        body: JSON.stringify(body_),
      });
      await body(res);
    };

    it("makes one public when its backup had it so, once, and not after its owner made it private", async () => {
      const open = await restored("public");
      expect(await publish(open.name)).toBe(200);
      expect(await visibility(open.repoId)).toBe("public");
      // Asked again: it's done.
      expect(await publish(open.name)).toBe(200);
      // Its owner made it private since: theirs to change from then on.
      await edit(open.repoId, { visibility: "private" });
      expect(await publish(open.name)).toBe(409);
      expect(await visibility(open.repoId)).toBe("private");
    });

    it("takes what the log carries for its destinations as nobody's act, before the creation or after it", async () => {
      const put =
        "INSERT INTO repo_events (seq, type, subject_kind, subject_id, payload, at) " +
        "SELECT MIN(seq) - 1, 'stream.put', 'repo', '', '{}', 1 FROM repo_events";
      const carried = await restored("public", "restore", (s) => {
        s.exec(put);
        expect(
          s.exec("SELECT type FROM repo_events ORDER BY seq LIMIT 1").one(),
        ).toEqual({ type: "stream.put" });
      });
      await sql(carried.repoId, (s) =>
        s.exec(put.replace("MIN(seq) - 1", "MAX(seq) + 1")),
      );
      expect(await publish(carried.name)).toBe(200);
      expect(await visibility(carried.repoId)).toBe("public");
    });

    for (const was of ["private", "internal"] as const)
      it(`leaves one whose backup had it ${was} private`, async () => {
        const shut = await restored(was);
        expect(await publish(shut.name)).toBe(409);
        expect(await visibility(shut.repoId)).toBe("private");
      });

    it("leaves one its owner worked in before it was published private", async () => {
      const used = await restored("public");
      await edit(used.repoId, { description: "Ours now" });
      expect(await publish(used.name)).toBe(409);
      expect(await visibility(used.repoId)).toBe("private");
    });

    it("leaves one private after a push by a caller with no account, which names no one and adds content all the same", async () => {
      const pushed = await restored("public");
      await sql(pushed.repoId, (s) =>
        s.exec(
          "INSERT INTO repo_events (type, subject_kind, subject_id, payload, at) VALUES ('refs.pushed', 'ref', 'refs/heads/main', '{}', 1)",
        ),
      );
      expect(await publish(pushed.name)).toBe(409);
      expect(await visibility(pushed.repoId)).toBe("private");
    });

    it("leaves one its owner made private, and had a public one's export restored into, private", async () => {
      const own = await restored("public", "owner");
      expect(await publish(own.name)).toBe(409);
      expect(await visibility(own.repoId)).toBe("private");
    });

    it("leaves a fork with the visibility it was made with", async () => {
      const fork = await restored("public");
      const parent = await repository("public");
      await sql(fork.repoId, (s) =>
        s.exec("UPDATE repo SET parent_id = ?", parent.repoId),
      );
      expect(await publish(fork.name)).toBe(422);
      expect(await visibility(fork.repoId)).toBe("private");
    });

    it("refuses one never restored", async () => {
      expect(await publish((await repository("private")).name)).toBe(409);
    });
  });

  it("takes rows before the ones they reference, and refuses one whose reference never comes", async () => {
    const src = await repository("private");
    await sql(src.repoId, (s) => {
      s.exec(
        "INSERT INTO releases (release_id, repo_id, tag, target, author_id, created_at) VALUES (5, ?, 'v1', 'main', ?, 1)",
        src.repoId,
        OWNER_ID,
      );
      s.exec(
        "INSERT INTO release_assets (asset_id, repo_id, release_id, name, content_type, bytes, state, uploader_id, created_at, updated_at) VALUES (6, ?, 5, 'a.zip', 'application/zip', 1, 'uploaded', ?, 1, 1)",
        src.repoId,
        OWNER_ID,
      );
    });
    const m = await body<Manifest>(await call(src.name, "POST", ""), 201);
    type Page = { columns: string[]; rows: unknown[][] };
    const pages = new Map<string, Page>();
    for (const { name } of m.tables)
      pages.set(
        name,
        await body<Page>(
          await call(src.name, "GET", `/${m.id}/tables/${name}`),
        ),
      );
    const names = [...pages.keys()];
    // The export lists the assets first, which is the order that failed.
    expect(names.indexOf("release_assets")).toBeLessThan(
      names.indexOf("releases"),
    );

    /** Restore every table but `without` into a new repository: the commit's answer, and its assets. */
    const into = async (
      without: string | null,
    ): Promise<{ status: number; assets: unknown[] }> => {
      const dst = await repository("private");
      await payer(dst.repoId);
      const { id } = await body<{ id: string }>(
        await restore(dst.name, "POST", "", { manifest: m }),
        201,
      );
      for (const [table, p] of pages)
        if (table !== without && p.rows.length > 0)
          await body(
            await restore(dst.name, "POST", `/${id}/tables/${table}`, {
              columns: p.columns,
              rows: p.rows,
            }),
          );
      const done = await restore(dst.name, "POST", `/${id}/commit`);
      await done.body?.cancel();
      return {
        status: done.status,
        assets: await sql(dst.repoId, (s) =>
          s.exec("SELECT asset_id, release_id FROM release_assets").toArray(),
        ),
      };
    };
    expect(await into(null)).toEqual({
      status: 200,
      assets: [{ asset_id: 6, release_id: 5 }],
    });
    expect(await into("releases")).toEqual({
      status: 409,
      assets: [],
    });
  });

  it("restores an older githost's export at its own migrations, then brings it forward", async () => {
    const src = await repository("private");
    await sql(src.repoId, (s) => {
      s.exec(
        "INSERT INTO issue_numbers (number, kind, at) VALUES (1, 'pull', 1)",
      );
      s.exec(
        "INSERT INTO issues (number, is_pull, title, author_id, author_relation, state, created_at, updated_at) VALUES (1, 1, 't', ?, 'OWNER', 'open', 1, 1)",
        OWNER_ID,
      );
      s.exec(
        "INSERT INTO pulls (number, head_ref, head_oid, head_repo_id, base_ref, base_oid, act) VALUES (1, 'refs/heads/x', ?, ?, 'refs/heads/main', ?, 0)",
        A,
        src.repoId,
        B,
      );
    });
    const m = await body<Manifest>(await call(src.name, "POST", ""), 201);
    type Page = { columns: string[]; rows: unknown[][] };
    const pages = new Map<string, Page>();
    for (const { name } of m.tables)
      pages.set(
        name,
        await body<Page>(
          await call(src.name, "GET", `/${m.id}/tables/${name}`),
        ),
      );
    // As a githost before pulls/14 (head_kept_at) and pulls/15 (an index) wrote it: those
    // migrations unknown to it, and its pulls without the column.
    const later = ["pulls/14", "pulls/15"];
    expect(m.migrations).toEqual(expect.arrayContaining(later));
    const pulls = pages.get("pulls")!;
    const kept = pulls.columns.indexOf("head_kept_at");
    expect(kept).toBeGreaterThan(-1);
    pages.set("pulls", {
      columns: pulls.columns.filter((_, i) => i !== kept),
      rows: pulls.rows.map((r) => r.filter((_, i) => i !== kept)),
    });
    const older = {
      ...m,
      migrations: m.migrations.filter((k) => !later.includes(k)),
    };
    const dst = await repository("private");
    await payer(dst.repoId);
    const { id } = await body<{ id: string }>(
      await restore(dst.name, "POST", "", { manifest: older }),
      201,
    );
    for (const [table, p] of pages)
      if (p.rows.length > 0)
        await body(
          await restore(dst.name, "POST", `/${id}/tables/${table}`, p),
        );
    await body(await restore(dst.name, "POST", `/${id}/commit`));
    expect(
      await sql(dst.repoId, (s) => ({
        pulls: s
          .exec("SELECT number, base_oid, head_kept_at FROM pulls")
          .toArray(),
        index: s
          .exec(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'pulls_base_oid'",
          )
          .toArray().length,
        applied: s
          .exec(
            "SELECT aspect || '/' || version AS k FROM _migrations WHERE aspect = 'pulls' ORDER BY version",
          )
          .toArray()
          .map((r) => r.k),
      })),
    ).toEqual({
      pulls: [{ number: 1, base_oid: B, head_kept_at: null }],
      index: 1,
      applied: MIGRATIONS.filter((x) => x.aspect === "pulls").map(
        (x) => x.aspect + "/" + String(x.version),
      ),
    });
  });

  it("leaves every table as a new repository has it, what an aspect adds to another's table too", async () => {
    const schema = (repoId: number): Promise<unknown[]> =>
      sql(repoId, (s) =>
        s
          .exec(
            "SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE '\\_r\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY type, name",
          )
          .toArray(),
      );
    const src = await repository("private");
    const m = await body<Manifest>(await call(src.name, "POST", ""), 201);
    expect(m.migrations).toContain("cancel-why/1");
    expect(m.migrations).toContain("job-cause/1");
    const fresh = await schema((await repository("private")).repoId);
    // This githost's export, then one from before cancel-why and approvers, which add columns to
    // ci_runs, and one from before job-cause, which adds one to ci_checks.
    for (const migrations of [
      m.migrations,
      m.migrations.filter((k) => k !== "cancel-why/1" && k !== "approvers/1"),
      m.migrations.filter((k) => k !== "job-cause/1"),
    ]) {
      const dst = await repository("private");
      await payer(dst.repoId);
      const { id } = await body<{ id: string }>(
        await restore(dst.name, "POST", "", { manifest: { ...m, migrations } }),
        201,
      );
      for (const { name, rows } of m.tables)
        if (rows > 0)
          await body(
            await restore(
              dst.name,
              "POST",
              `/${id}/tables/${name}`,
              await body<{ columns: string[]; rows: unknown[][] }>(
                await call(src.name, "GET", `/${m.id}/tables/${name}`),
              ),
            ),
          );
      await body(await restore(dst.name, "POST", `/${id}/commit`));
      expect(await schema(dst.repoId)).toEqual(fresh);
      expect(
        await sql(dst.repoId, (s) =>
          s
            .exec(
              "SELECT COUNT(canceled_why) AS n, (SELECT COUNT(*) FROM _migrations) AS applied FROM ci_runs",
            )
            .one(),
        ),
      ).toEqual({ n: 0, applied: MIGRATIONS.length });
    }
  });

  it("remakes an aspect that only changes another's tables or rows, and no other", () => {
    const one = (aspect: string, sql: string): Migration => ({
      aspect,
      version: 1,
      name: aspect,
      sql,
    });
    const list = [
      one("notes", "CREATE TABLE notes (id INTEGER PRIMARY KEY, kind TEXT);"),
      one("logs", "CREATE TABLE logs (id INTEGER PRIMARY KEY);"),
      one("column", "ALTER TABLE notes ADD COLUMN at INTEGER;"),
      one("index", "CREATE INDEX notes_kind ON notes (kind);"),
      one("update", "UPDATE notes SET kind = 'a' WHERE kind IS NULL;"),
      one("delete", "DELETE FROM notes WHERE kind = 'b';"),
      one("insert", "INSERT OR IGNORE INTO notes (id) SELECT id FROM logs;"),
      one(
        "rebuild",
        "CREATE TABLE notes_next (id INTEGER PRIMARY KEY); DROP TABLE notes; ALTER TABLE notes_next RENAME TO notes;",
      ),
      one("other", "-- Not notes.\nDELETE FROM logs;"),
      one(
        "trigger",
        "CREATE TRIGGER logs_ai AFTER INSERT ON logs BEGIN UPDATE notes SET kind = CASE WHEN 1 THEN 'a' END; DELETE FROM notes; END;",
      ),
      one(
        "maker",
        "CREATE TABLE marks (id INTEGER); INSERT INTO marks SELECT id FROM notes;",
      ),
    ];
    expect([
      ...RestoreSql.changers(list, RestoreSql.owners(list), new Set(["notes"])),
    ]).toEqual(["column", "index", "update", "delete", "insert", "rebuild"]);
  });

  it("credits an issue file's history to who pushed it, in an export from before record-credit too", async () => {
    const src = await repository("private");
    const sha = "5".repeat(40);
    await sql(src.repoId, (s) => {
      s.exec(
        "INSERT INTO commit_pushes (oid, agent_id, seq, at, act) VALUES (?, ?, 1, 1000, 0)",
        sha,
        OWNER_ID,
      );
      // As it was stored before: the commit's author line, another account's.
      s.exec(
        "INSERT INTO record_history (subject, sha, at, author, changed, body, comments, created) VALUES ('issues/wrap.md', ?, 1000, ?, '[]', 0, '[]', 1)",
        sha,
        JSON.stringify({ accountId: OTHER_ID, name: "other" }),
      );
    });
    const m = await body<Manifest>(await call(src.name, "POST", ""), 201);
    expect(m.migrations).toContain("record-credit/1");
    const dst = await repository("private");
    await payer(dst.repoId);
    const { id } = await body<{ id: string }>(
      await restore(dst.name, "POST", "", {
        manifest: {
          ...m,
          migrations: m.migrations.filter((k) => k !== "record-credit/1"),
        },
      }),
      201,
    );
    for (const { name, rows } of m.tables)
      if (rows > 0)
        await body(
          await restore(
            dst.name,
            "POST",
            `/${id}/tables/${name}`,
            await body<{ columns: string[]; rows: unknown[][] }>(
              await call(src.name, "GET", `/${m.id}/tables/${name}`),
            ),
          ),
        );
    await body(await restore(dst.name, "POST", `/${id}/commit`));
    const got = await sql(dst.repoId, (s) =>
      s
        .exec<{ who: number; pusher: number; claimed: string }>(
          "SELECT json_extract(h.author, '$.accountId') AS who, c.agent_id AS pusher, json_extract(h.author, '$.claimed.name') AS claimed " +
            "FROM record_history h JOIN commit_pushes c ON c.oid = h.sha WHERE h.sha = ?",
          sha,
        )
        .one(),
    );
    expect(got.pusher).toEqual(expect.any(Number));
    expect(got).toEqual({
      who: got.pusher,
      pusher: got.pusher,
      claimed: "other",
    });
  });

  it("takes an export from before an aspect was retired, its tables dropped after (answers, 12-17)", async () => {
    const src = await repository("private");
    const m = await body<Manifest>(await call(src.name, "POST", ""), 201);
    type Page = { columns: string[]; rows: unknown[][] };
    const pages = new Map<string, Page>();
    for (const { name } of m.tables)
      pages.set(
        name,
        await body<Page>(
          await call(src.name, "GET", `/${m.id}/tables/${name}`),
        ),
      );
    expect(m.migrations).toEqual(
      expect.arrayContaining(["answers/1", "answers/2", "record/14"]),
    );
    const answers = {
      name: "answers",
      columns: ["path", "version", "at"],
      rows: 1,
      ids: {},
    };
    for (const shape of [
      // As githost.ai's repositories exported on 12-17 (56 of 84 refused): answers/1 recorded and
      // answers/2 not yet, its code deleted with its list; record/14 had dropped its tables.
      {
        migrations: m.migrations.filter((k) => k !== "answers/2"),
        tables: m.tables,
      },
      // From before record/14: answers' tables still there, one with a row.
      {
        migrations: m.migrations.filter(
          (k) => k !== "answers/2" && !/^record\/(1[4-9]|[2-9]\d)$/.test(k),
        ),
        tables: [...m.tables, answers],
      },
    ]) {
      const dst = await repository("private");
      await payer(dst.repoId);
      const { id } = await body<{ id: string }>(
        await restore(dst.name, "POST", "", { manifest: { ...m, ...shape } }),
        201,
      );
      for (const [table, p] of pages)
        if (p.rows.length > 0)
          await body(
            await restore(dst.name, "POST", `/${id}/tables/${table}`, p),
          );
      if (shape.tables.includes(answers))
        await body(
          await restore(dst.name, "POST", `/${id}/tables/answers`, {
            columns: answers.columns,
            rows: [["decisions/x.md", 1, 1]],
          }),
        );
      await body(await restore(dst.name, "POST", `/${id}/commit`));
      expect(
        await sql(dst.repoId, (s) => ({
          tables: s
            .exec(
              "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'answer%'",
            )
            .toArray(),
          applied: s
            .exec(
              "SELECT COUNT(*) AS n FROM _migrations WHERE aspect || '/' || version IN ('answers/2', 'record/14')",
            )
            .one().n,
        })),
      ).toEqual({ tables: [], applied: 2 });
    }
  });

  it("keeps a retired agent's name on what they did", async () => {
    const src = await repository("private");
    const RETIRED = 2 ** 40 + 900_077;
    await env.directory
      .prepare(
        "INSERT INTO agents (id, owner_id, name, name_lc, retired_at) VALUES (?, ?, 'left', 'left', 1)",
      )
      .bind(RETIRED, OWNER_ID)
      .run();
    await sql(src.repoId, (s) => {
      for (const [n, author] of [
        [1, RETIRED],
        [2, OTHER_ID],
      ] as const) {
        s.exec(
          "INSERT INTO issue_numbers (number, kind, at) VALUES (?, 'issue', 1)",
          n,
        );
        s.exec(
          "INSERT INTO issues (number, is_pull, title, author_id, author_relation, state, created_at, updated_at) VALUES (?, 0, 't', ?, 'NONE', 'open', 1, 1)",
          n,
          author,
        );
      }
    });
    const m = await body<Manifest>(await call(src.name, "POST", ""), 201);
    const dst = await repository("private");
    await payer(dst.repoId);
    const { id } = await body<{ id: string }>(
      await restore(dst.name, "POST", "", { manifest: m }),
      201,
    );
    for (const { name } of m.tables) {
      const p = await body<{ columns: string[]; rows: unknown[][] }>(
        await call(src.name, "GET", `/${m.id}/tables/${name}`),
      );
      if (p.rows.length > 0)
        await body(await restore(dst.name, "POST", `/${id}/tables/${name}`, p));
    }
    await body(await restore(dst.name, "POST", `/${id}/commit`));
    expect(
      await sql(dst.repoId, (s) =>
        s
          .exec("SELECT number, author_id FROM issues ORDER BY number")
          .toArray(),
      ),
    ).toContainEqual({ number: 1, author_id: RETIRED });
  });

  it("refuses an export no githost wrote: one that skips a migration of an aspect it restores", async () => {
    const src = await repository("private");
    const m = await body<Manifest>(await call(src.name, "POST", ""), 201);
    const dst = await repository("private");
    const gap = await body<{ message: string }>(
      await restore(dst.name, "POST", "", {
        manifest: {
          ...m,
          migrations: m.migrations.filter((k) => k !== "pulls/8"),
        },
      }),
      409,
    );
    expect(gap.message).toContain("skip pulls/8");
  });

  it("refuses a newer githost's export, and takes this one's", async () => {
    const src = await repository("private");
    const m = await body<Manifest>(await call(src.name, "POST", ""), 201);
    const dst = await repository("private");
    const newer = await body<{ message: string }>(
      await restore(dst.name, "POST", "", {
        manifest: { ...m, migrations: [...m.migrations, "pulls/99"] },
      }),
      409,
    );
    expect(newer.message).toContain("newer githost");
    // The same version's export is taken.
    await body(await restore(dst.name, "POST", "", { manifest: m }), 201);
  });

  it("takes an object in parts it started, and no other upload (B-9, B-10)", async () => {
    const src = await repository("private");
    const m = await body<Manifest>(await call(src.name, "POST", ""), 201);
    const dst = await repository("private");
    const { id } = await body<{ id: string }>(
      await restore(dst.name, "POST", "", { manifest: m }),
      201,
    );
    const path = encodeURIComponent("ci/{key}/logs/5");
    const { upload, partSize } = await body<{
      upload: string;
      partSize: number;
    }>(await restore(dst.name, "POST", `/${id}/uploads?path=${path}`), 201);
    expect(partSize).toBe(64 << 20);
    const bytes = new TextEncoder().encode("a log");
    expect(
      (
        await restore(
          dst.name,
          "PUT",
          `/${id}/uploads/${upload}/parts/0`,
          bytes,
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await restore(
          dst.name,
          "PUT",
          `/${id}/uploads/${upload}/parts/10001`,
          bytes,
        )
      ).status,
    ).toBe(400);
    const stranger = crypto.randomUUID();
    expect(
      (
        await restore(
          dst.name,
          "PUT",
          `/${id}/uploads/${stranger}/parts/1`,
          bytes,
        )
      ).status,
    ).toBe(404);
    const part = await body<{ partNumber: number; etag: string }>(
      await restore(dst.name, "PUT", `/${id}/uploads/${upload}/parts/1`, bytes),
    );
    for (const parts of [[], [{ partNumber: 1 }], "x"])
      expect(
        (
          await restore(dst.name, "POST", `/${id}/uploads/${upload}/complete`, {
            parts,
          })
        ).status,
      ).toBe(400);
    expect(
      await body(
        await restore(
          dst.name,
          "POST",
          `/${id}/uploads/${upload}/complete?path=${path}`,
          {
            parts: [part],
          },
        ),
      ),
    ).toEqual({ path: "ci/{key}/logs/5", size: 5 });
    expect(
      await (
        await env.packs.get("ci/r" + String(dst.repoId) + "/logs/5")
      )?.text(),
    ).toBe("a log");
    // Completed, it's no upload of this restore's any more.
    expect(
      (
        await restore(
          dst.name,
          "PUT",
          `/${id}/uploads/${upload}/parts/2`,
          bytes,
        )
      ).status,
    ).toBe(404);
    expect((await restore(dst.name, "DELETE", "/" + id)).status).toBe(204);
    expect((await restore(dst.name, "POST", `/${id}/commit`)).status).toBe(404);
  });
});

describe("restore: no upload left open", () => {
  /**
   * A fresh restore into an empty repository: its name, repo id and restore id. Staged, it has the
   * export's rows too, so it commits.
   */
  async function begun(
    staged = false,
  ): Promise<{ name: string; repoId: number; id: string }> {
    const src = await repository("private");
    const m = await body<Manifest>(await call(src.name, "POST", ""), 201);
    const dst = await repository("private");
    const { id } = await body<{ id: string }>(
      await restore(dst.name, "POST", "", { manifest: m }),
      201,
    );
    if (staged)
      for (const t of m.tables) {
        const page = await body<{ columns: string[]; rows: unknown[][] }>(
          await call(src.name, "GET", `/${m.id}/tables/${t.name}`),
        );
        if (page.rows.length > 0)
          await body(
            await restore(dst.name, "POST", `/${id}/tables/${t.name}`, page),
          );
      }
    return { ...dst, id };
  }

  /** An upload begun in restore `id`: its handle, and R2's key and upload id. */
  async function begin(
    r: { name: string; repoId: number; id: string },
    n: number,
  ): Promise<{ upload: string; key: string; r2Upload: string }> {
    const path = encodeURIComponent(`ci/{key}/logs/${String(n)}`);
    const { upload } = await body<{ upload: string }>(
      await restore(r.name, "POST", `/${r.id}/uploads?path=${path}`),
      201,
    );
    const row = await sql(r.repoId, (s) =>
      s
        .exec<{ r2_upload: string; key: string }>(
          "SELECT r2_upload, key FROM _r_uploads WHERE upload_id = ?",
          upload,
        )
        .one(),
    );
    return { upload, key: row.key, r2Upload: row.r2_upload };
  }

  /** Whether R2 still has the upload open: a part it takes. */
  async function isOpen(u: {
    key: string;
    r2Upload: string;
  }): Promise<boolean> {
    try {
      await env.packs
        .resumeMultipartUpload(u.key, u.r2Upload)
        .uploadPart(9, "probe");
      return true;
    } catch {
      return false;
    }
  }

  const BYTES = new TextEncoder().encode("a log");

  it("served, failed and abandoned uploads: a dropped restore leaves only what completed", async () => {
    const r = await begun();
    const served = await begin(r, 1);
    const part = await body<{ partNumber: number; etag: string }>(
      await restore(
        r.name,
        "PUT",
        `/${r.id}/uploads/${served.upload}/parts/1`,
        BYTES,
      ),
    );
    await body(
      await restore(
        r.name,
        "POST",
        `/${r.id}/uploads/${served.upload}/complete`,
        {
          parts: [part],
        },
      ),
    );
    const failed = await begin(r, 2);
    await body(
      await restore(
        r.name,
        "PUT",
        `/${r.id}/uploads/${failed.upload}/parts/1`,
        BYTES,
      ),
    );
    expect(
      (
        await restore(
          r.name,
          "POST",
          `/${r.id}/uploads/${failed.upload}/complete`,
          {
            parts: [{ partNumber: 1, etag: "wrong" }],
          },
        )
      ).status,
    ).toBe(400);
    const abandoned = await begin(r, 3);
    expect(await isOpen(failed)).toBe(true);
    expect(await isOpen(abandoned)).toBe(true);

    expect((await restore(r.name, "DELETE", "/" + r.id)).status).toBe(204);
    expect([await isOpen(failed), await isOpen(abandoned)]).toEqual([
      false,
      false,
    ]);
    expect(await env.packs.head(served.key)).not.toBeNull();
  });

  it("an expired restore aborts what it held open", async () => {
    const r = await begun();
    const abandoned = await begin(r, 1);
    await sql(r.repoId, (s) => s.exec("UPDATE _r_state SET until = 0"));
    await runInDurableObject(domain(r.repoId), async (instance: RepoDomain) => {
      const context = instance.initContext();
      if (context === undefined) throw new Error("not constructed");
      await RestoreOps.expire(context, r.id);
    });
    expect(await isOpen(abandoned)).toBe(false);
  });

  it("a commit, or another restore's start, aborts what the staging held open", async () => {
    const r = await begun(true);
    const left = await begin(r, 1);
    expect(
      (await restore(r.name, "POST", `/${r.id}/commit`)).status,
    ).toBeLessThan(300);
    expect(await isOpen(left)).toBe(false);

    const again = await begun();
    const replaced = await begin(again, 1);
    const src = await repository("private");
    const m = await body<Manifest>(await call(src.name, "POST", ""), 201);
    await body(await restore(again.name, "POST", "", { manifest: m }), 201);
    expect(await isOpen(replaced)).toBe(false);
  });

  it("holds at most MAX_OPEN_UPLOADS open, so ending one is a fixed number of calls", async () => {
    const r = await begun();
    const open = [];
    for (let i = 0; i < RestoreOps.MAX_OPEN_UPLOADS; i++)
      open.push(await begin(r, i));
    const path = encodeURIComponent("ci/{key}/logs/99");
    expect(
      (await restore(r.name, "POST", `/${r.id}/uploads?path=${path}`)).status,
    ).toBe(409);
    expect((await restore(r.name, "DELETE", "/" + r.id)).status).toBe(204);
    for (const u of open) expect(await isOpen(u)).toBe(false);
  });
});
