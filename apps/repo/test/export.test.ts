// A repository's export (design/export-restore.md; parity B-1..B-5): every table classified, the
// snapshot's moment held while writes go on, the people its rows name, and its objects by path,
// all through RepoService as api calls it.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type {
  DurableObjectState,
  DurableObjectStub,
} from "@cloudflare/workers-types";
import type { Principal } from "@githost/lib/claims";
import { describe, expect, it } from "vitest";
import * as ExportSql from "../src/export/export-sql.ts";
import { EXPORTED, NOT_EXPORTED } from "../src/export/export-tables.ts";
import type { Manifest } from "../src/export/export.ts";
import * as PacksSql from "../src/packs/packs-sql.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Repo from "../src/repo/repo.ts";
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
    }),
  });
  expect(made.status).toBe(201);
  return { name, repoId };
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

describe("RepoService /export", () => {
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
      [OWNER_ID, "w1", "main", "[]", 1, 1],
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
    expect(await collectable()).toEqual([pack]);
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
});
