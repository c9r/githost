// Tenants (program reads.md "Tenants: complete isolation", step 1): the directory says which
// tenant every account and repository belongs to, mirrored to DB_ACCOUNTS, and events carry it.
import { constructed } from "./construct";
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
  SELF,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { repoStub, tenantStub } from "../src/env";
import {
  orgIdentity,
  type OrgEvent,
  type QueueBody,
  type RepoEvent,
  repoIdentity,
  type StateMessage,
} from "../src/events/emit";
import type { JsonObject } from "../src/json";
import { fakeBatch, fakeMessage } from "./batch";
import { indexConsumer, TENANTS_PER_BATCH } from "../src/events/queue";
import registry0004 from "../migrations/registry/0004-tenants.sql";

const e = env;
const ADMIN = {
  authorization: "Bearer test-admin",
  "content-type": "application/json",
};
const as = (token: string) => ({
  authorization: `Bearer ${token}`,
  "content-type": "application/json",
});
async function call<T = Record<string, unknown>>(
  method: string,
  path: string,
  body?: unknown,
  headers = ADMIN,
): Promise<T> {
  const r = await SELF.fetch(`http://h${path}`, {
    method,
    headers,
    body: body === undefined ? null : JSON.stringify(body),
  });
  expect(r.status, `${method} ${path}: ${r.status}`).toBeLessThan(300);
  return (r.status === 204 ? {} : await r.json()) as T;
}
const d1 = (sql: string, ...args: unknown[]) =>
  e.accounts
    .prepare(sql)
    .bind(...args)
    .first<Record<string, unknown>>();
const idOf = async (login: string) =>
  (await d1("SELECT id FROM accounts WHERE login_lc = ?", login.toLowerCase()))!
    .id as number;
const tenantOfAccount = async (login: string) =>
  (
    await d1(
      "SELECT t.tenant FROM accounts a JOIN account_tenants t ON t.id = a.id WHERE a.login_lc = ?",
      login.toLowerCase(),
    )
  )?.tenant;
const tenantOfRepo = async (full: string) =>
  (
    await d1(
      "SELECT t.tenant FROM repos r JOIN repo_tenants t ON t.id = r.id WHERE r.full_name_lc = ?",
      full.toLowerCase(),
    )
  )?.tenant;

describe("tenants in the directory", () => {
  it("people and orgs are tenants of their own; a Bot is its owner's; a repository is its owner's", async () => {
    const ann = await call<{ name: string; token: string }>(
      "POST",
      "/api/users",
      { login: "ten-ann" },
    );
    await call("POST", "/api/orgs", { login: "ten-org", owners: ["ten-ann"] });
    // A site admin's named owners are invited (threat review H6).
    await call(
      "PATCH",
      "/api/v3/user/memberships/orgs/ten-org",
      { state: "active" },
      as(ann.token),
    );
    await call(
      "POST",
      "/api/v3/user/agents",
      { login: "ten-bot" },
      as(ann.token),
    );
    await call(
      "POST",
      "/api/v3/orgs/ten-org/agents",
      { login: "ten-obot" },
      as(ann.token),
    );
    await call("POST", "/acceptance/agents", { name: "ten-acc" });
    const ann_id = await idOf("ten-ann");
    const org_id = await idOf("ten-org");
    expect(await tenantOfAccount("ten-ann")).toBe(ann_id);
    expect(await tenantOfAccount("ten-org")).toBe(org_id);
    expect(await tenantOfAccount("ten-ann/ten-bot")).toBe(ann_id);
    expect(await tenantOfAccount("ten-org/ten-obot")).toBe(org_id);
    expect(await tenantOfAccount("ten-acc")).toBe(await idOf("acceptance"));
    expect(
      await d1("SELECT kind, replicas FROM tenants WHERE id = ?", ann_id),
    ).toEqual({ kind: "person", replicas: 0 });
    expect(await d1("SELECT kind FROM tenants WHERE id = ?", org_id)).toEqual({
      kind: "org",
    });
    expect(
      await d1(
        "SELECT 1 AS x FROM tenants WHERE id = ?",
        await idOf("ten-ann/ten-bot"),
      ),
    ).toBeNull();

    await call(
      "POST",
      "/api/repos",
      { owner: "ten-org", name: "r1" },
      as(ann.token),
    );
    await call(
      "POST",
      "/api/repos",
      { owner: "ten-ann", name: "r2" },
      as(ann.token),
    );
    await call("POST", "/acceptance/repos", {
      name: "ten-r3",
      writers: ["ten-acc"],
      readers: [],
    });
    expect(await tenantOfRepo("ten-org/r1")).toBe(org_id);
    expect(await tenantOfRepo("ten-ann/r2")).toBe(ann_id);
    expect(await tenantOfRepo("acceptance/ten-r3")).toBe(
      await idOf("acceptance"),
    );

    // Events carry their tenant: the repository's, and an account's own.
    for (const [full, t] of [
      ["ten-org/r1", org_id],
      ["ten-ann/r2", ann_id],
    ] as const)
      expect(
        await runInDurableObject(
          await constructed(repoStub(e, full)),
          (_i, s) => repoIdentity(s.storage.sql)?.tenant,
        ),
      ).toBe(t);
    const acct = (login: string) => e.ACCOUNT.get(e.ACCOUNT.idFromName(login));
    expect(
      await runInDurableObject(
        acct("ten-org"),
        (_i, s) => orgIdentity(s.storage.sql)?.tenant,
      ),
    ).toBe(org_id);
    expect(
      await runInDurableObject(
        acct("ten-org/ten-obot"),
        (_i, s) => orgIdentity(s.storage.sql)?.tenant,
      ),
    ).toBe(org_id);

    // A deleted repository leaves the directory, tenant row and all.
    const del = await SELF.fetch("http://h/api/v3/repos/ten-ann/r2", {
      method: "DELETE",
      headers: as(ann.token),
    });
    expect(del.status).toBe(204);
    expect(await tenantOfRepo("ten-ann/r2")).toBeUndefined();
  });

  it("the migration gives accounts and repositories from before tenants theirs (and is safe to run again)", async () => {
    const reg = e.REGISTRY.get(e.REGISTRY.idFromName("ten-backfill"));
    const rows = await runInDurableObject(reg, (_i, s) => {
      const sql = s.storage.sql;
      sql.exec(
        "INSERT INTO accounts (login_lc, login, type, owner, created_at) VALUES ('u', 'u', 'User', NULL, 0), ('b', 'b', 'Bot', 'U', 0), ('lost', 'lost', 'Bot', 'gone', 0)",
      );
      sql.exec(
        "INSERT INTO repos (full_name_lc, owner, name, handle, created_at) VALUES ('u/x', 'u', 'x', 'u/x', 0), ('b/y', 'b', 'y', 'b/y', 0)",
      );
      sql.exec(
        "DELETE FROM account_tenants; DELETE FROM repo_tenants; DELETE FROM tenants",
      );
      sql.exec(registry0004);
      sql.exec(registry0004);
      return {
        accounts: sql
          .exec(
            "SELECT a.login, t.tenant = (SELECT id FROM accounts WHERE login = ?) AS own_u, t.tenant = a.id AS own FROM accounts a JOIN account_tenants t ON t.id = a.id ORDER BY a.login",
            "u",
          )
          .toArray(),
        repos: sql
          .exec(
            "SELECT r.handle, t.tenant = (SELECT id FROM accounts WHERE login = 'u') AS u FROM repos r JOIN repo_tenants t ON t.id = r.id ORDER BY r.handle",
          )
          .toArray(),
        tenants: sql
          .exec(
            "SELECT a.login, k.kind FROM tenants k JOIN accounts a ON a.id = k.id ORDER BY a.login",
          )
          .toArray(),
      };
    });
    expect(rows.accounts).toEqual([
      { login: "acceptance", own_u: 0, own: 1 },
      { login: "b", own_u: 1, own: 0 },
      { login: "lost", own_u: 0, own: 1 },
      { login: "u", own_u: 1, own: 1 },
    ]);
    expect(rows.repos).toEqual([
      { handle: "b/y", u: 1 },
      { handle: "u/x", u: 1 },
    ]);
    expect(rows.tenants).toEqual([
      { login: "acceptance", kind: "org" },
      { login: "lost", kind: "person" },
      { login: "u", kind: "person" },
    ]);
  });
});

// Step 2: each tenant's index, written by the `index` consumer.
const ev = (
  rid: number,
  full: string,
  seq: number,
  type: string,
  action: string | null,
  payload: JsonObject,
  tenant?: number,
): RepoEvent => ({
  seq,
  id: `${rid}:${seq}`,
  repo: {
    id: rid,
    full_name: full,
    visibility: "private",
    ...(tenant !== undefined ? { tenant } : {}),
  },
  type,
  action,
  actor: { id: 5, login: "mo", type: "User" },
  at: new Date().toISOString(),
  payload,
});
const orgEv = (
  id: number,
  login: string,
  seq: number,
  type: string,
  action: string,
  payload: JsonObject,
): OrgEvent => ({
  seq,
  id: `org:${id}:${seq}`,
  repo: null,
  organization: { id, login },
  type,
  action,
  actor: { id: 0, login: "o", type: "User" },
  at: new Date().toISOString(),
  payload,
});
const state = (rid: number, full: string, v: number): StateMessage => ({
  type: "githost.state",
  id: `s${rid}:${v}`,
  v,
  repo: { id: rid, full_name: full, visibility: "private" },
  summary: {
    head: "main",
    refs: v,
    updatedAt: v,
    lastPush: null,
    openReviews: 1,
  },
  reviews: [
    {
      kind: "pull",
      id: 1,
      state: "open",
      updated_at: v,
      data: { title: `t${v}` },
    },
  ],
});
const rows = (t: number, sql: string) =>
  runInDurableObject(tenantStub(e, t), (_i, s) =>
    s.storage.sql.exec(sql).toArray(),
  );
function indexBatch(bodies: QueueBody[]) {
  const messages = bodies.map((body) => fakeMessage(body));
  return {
    batch: fakeBatch<QueueBody>("githost-index", messages),
    retried: () =>
      messages.filter((m) => m.retried !== null).map((m) => m.body),
  };
}

describe("each tenant's index", () => {
  it("ingest keeps the tenant's repositories, grants, members, teams, feed and reviews, by repository id", async () => {
    const T = 7101;
    const full = "tx/feed";
    await tenantStub(e, T).ingest(T, [
      orgEv(T, "tx", 1, "account", "created", {
        account: { id: T, login: "tx", type: "Organization" },
        site_admin: false,
      }),
      orgEv(T, "tx", 2, "organization", "member_added", {
        membership: { user: { login: "mo" }, role: "admin" },
      }),
      orgEv(T, "tx", 3, "team", "created", { team: { id: 4, slug: "core" } }),
      orgEv(T, "tx", 4, "membership", "added", {
        scope: "team",
        team: { id: 4 },
        member: { login: "tia" },
      }),
      ev(31, full, 1, "repository", "created", {
        collaborators: [{ login: "mo", role: "admin", refs: null }],
      }),
      ev(31, full, 2, "member", "added", {
        member: { login: "rob" },
        role: "read",
      }),
      ev(31, full, 3, "team", "added_to_repository", {
        team: { id: 4, permission: "push" },
      }),
      ev(31, full, 4, "push", null, {
        ref: "refs/heads/main",
        before: "a".repeat(40),
        after: "b".repeat(40),
      }),
      state(31, full, 2),
      state(31, full, 1),
    ]);
    expect(
      await rows(
        T,
        "SELECT id, repo, owner, refs, state_v, seen_seq, deleted FROM repos",
      ),
    ).toEqual([
      {
        id: 31,
        repo: full,
        owner: "tx",
        refs: 2,
        state_v: 2,
        seen_seq: 4,
        deleted: 0,
      },
    ]);
    expect(
      await rows(T, "SELECT login, role FROM access ORDER BY login"),
    ).toEqual([
      { login: "mo", role: "admin" },
      { login: "rob", role: "reader" },
    ]);
    expect(await rows(T, "SELECT login, role FROM org_members")).toEqual([
      { login: "mo", role: "admin" },
    ]);
    expect(await rows(T, "SELECT base FROM org_base")).toEqual([
      { base: "reader" },
    ]);
    expect(
      await rows(T, "SELECT tid, login, present FROM team_members"),
    ).toEqual([{ tid: 4, login: "tia", present: 1 }]);
    expect(await rows(T, "SELECT rid, tid, role FROM team_grants")).toEqual([
      { rid: 31, tid: 4, role: "writer" },
    ]);
    expect(
      await rows(T, "SELECT tenant, rid, type FROM feed ORDER BY seq"),
    ).toEqual([
      { tenant: T, rid: 31, type: "team" },
      { tenant: T, rid: 31, type: "ref.updated" },
    ]);
    expect(
      await rows(
        T,
        "SELECT number, v, json_extract(data, '$.title') AS title FROM review_index",
      ),
    ).toEqual([{ number: 1, v: 2, title: "t2" }]);
    // A replay changes nothing; a deleted repository stays deleted, its grants and reviews gone.
    await tenantStub(e, T).ingest(T, [
      ev(31, full, 4, "push", null, { ref: "refs/heads/main" }),
      ev(31, full, 5, "repository", "deleted", {}),
      ev(31, full, 6, "member", "added", {
        member: { login: "late" },
        role: "read",
      }),
    ]);
    expect(await rows(T, "SELECT count(*) AS n FROM feed")).toEqual([{ n: 2 }]);
    expect(await rows(T, "SELECT deleted FROM repos WHERE id = 31")).toEqual([
      { deleted: 1 },
    ]);
    expect(await rows(T, "SELECT count(*) AS n FROM access")).toEqual([
      { n: 0 },
    ]);
  });

  it("the index consumer routes each message to its tenant: carried, or its owner's from the directory; at most TENANTS_PER_BATCH a run", async () => {
    await call("POST", "/api/users", { login: "tr-own" });
    const owner = await idOf("tr-own");
    const carriedTenants = Array.from(
      { length: TENANTS_PER_BATCH },
      (_, i) => 7200 + i,
    );
    const bodies = [
      ...carriedTenants.map((t, i) =>
        ev(
          7300 + i,
          `tc${i}/r`,
          1,
          "repository",
          "created",
          { collaborators: [] },
          t,
        ),
      ),
      // Not carried (a DO from before tenants): its owner's, from DB_ACCOUNTS.
      ev(7400, "tr-own/r", 1, "repository", "created", { collaborators: [] }),
      // An owner the directory doesn't have: no tenant keeps it.
      ev(7401, "tr-nobody/r", 1, "repository", "created", {
        collaborators: [],
      }),
    ];
    const { batch, retried } = indexBatch(bodies);
    await indexConsumer(batch, e);
    // Six tenants were written; the seventh (tr-own's) comes back for the next run.
    expect(retried().map((b) => b.repo?.id)).toEqual([7400]);
    for (const [i, t] of carriedTenants.entries())
      expect(await rows(t, "SELECT id FROM repos")).toEqual([{ id: 7300 + i }]);
    const again = indexBatch(retried());
    await indexConsumer(again.batch, e);
    expect(again.retried()).toEqual([]);
    expect(await rows(owner, "SELECT id, repo FROM repos")).toEqual([
      { id: 7400, repo: "tr-own/r" },
    ]);
  });
});

// Step 3: every cross-repository read is one Tenant DO; a person's view across tenants is fed
// into their own; removing a member or collaborator hides at once.
async function until<T>(
  f: () => Promise<T>,
  ok: (v: T) => boolean,
  what: string,
): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = await f();
    if (ok(v)) return v;
    if (Date.now() - t0 > 15_000) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}
// What a read answers: an object or a list, the tests narrow it where they read it.
type Reply = Record<string, unknown> & unknown[];
const get = async <T = Reply>(
  path: string,
  headers: Record<string, string>,
) => {
  const r = await SELF.fetch(`http://h${path}`, { headers });
  return {
    status: r.status,
    headers: r.headers,
    json: await r.json<T>(),
  };
};
const names = (rs: unknown) => (rs as { name: string }[]).map((r) => r.name);
const A = "a".repeat(40);

describe("reads from tenants", () => {
  it("an org's repositories reach a member's own tenant, and leave it in the request that removes them", async () => {
    const ann = await call<{ name: string; token: string }>(
      "POST",
      "/api/users",
      { login: "vw-ann" },
    );
    const bob = await call<{ name: string; token: string }>(
      "POST",
      "/api/users",
      { login: "vw-bob" },
    );
    await call("POST", "/api/orgs", {
      login: "vw-org",
      owners: ["vw-ann"],
      baseRole: "read",
    });
    await call(
      "PATCH",
      "/api/v3/user/memberships/orgs/vw-org",
      { state: "active" },
      as(ann.token),
    );
    await call(
      "POST",
      "/api/repos",
      { owner: "vw-org", name: "r1" },
      as(ann.token),
    );
    await call(
      "PUT",
      "/api/v3/orgs/vw-org/memberships/vw-bob",
      { role: "member" },
      as(ann.token),
    );
    await call(
      "PATCH",
      "/api/v3/user/memberships/orgs/vw-org",
      { state: "active" },
      as(bob.token),
    );
    await repoStub(e, "vw-org/r1").update(
      { repo: "vw-org/r1", name: "vw-ann", kind: "user" },
      [{ ref: "refs/heads/main", old: "0".repeat(40), new: A }],
      false,
    );
    // bob's dashboard is his own tenant: the org's repository and its push, fed there.
    const B = as(bob.token);
    await until(
      () => get("/api/repos", B),
      (r) => names(r.json).includes("vw-org/r1"),
      "bob's repositories list the org's",
    );
    const feed = await until(
      () => get("/api/events?last=50", B),
      (r) =>
        (r.json.events as { repo: string; type: string }[]).some(
          (x) => x.repo === "vw-org/r1" && x.type === "ref.updated",
        ),
      "bob's feed has the push",
    );
    const bobT = await idOf("vw-bob");
    expect(
      await rows(
        bobT,
        "SELECT login, role, tenant = (SELECT 1) AS x FROM views",
      ),
    ).toEqual([{ login: "vw-bob", role: "reader", x: 0 }]);
    // The org's page is the org's tenant: bob reads r1 there as a member.
    const orgRepos = (await get("/api/v3/orgs/vw-org/repos", B)).json as {
      full_name: string;
    }[];
    expect(orgRepos.map((r) => r.full_name)).toEqual(["vw-org/r1"]);

    // A cursor from bob's feed means nothing to the org's: 410, as an Index-era cursor does.
    const cursor = feed.json.cursor as string;
    const foreign = await get(`/api/events?repo=vw-org/r1&after=${cursor}`, B);
    expect(foreign.status).toBe(410);
    expect((await get("/api/events?after=5", B)).status).toBe(410);
    expect((await get(`/api/events?after=${cursor}`, B)).status).toBe(200);

    // Removed from the org: gone from bob's lists in that same request, before any queue runs.
    const del = await SELF.fetch(
      "http://h/api/v3/orgs/vw-org/memberships/vw-bob",
      { method: "DELETE", headers: as(ann.token) },
    );
    expect(del.status).toBe(204);
    expect(names((await get("/api/repos", B)).json)).not.toContain("vw-org/r1");
    expect(
      (await get("/api/events?last=50", B)).json.events as { repo: string }[],
    ).not.toContainEqual(expect.objectContaining({ repo: "vw-org/r1" }));
    // And it stays gone once the org's tenant has applied the removal.
    await new Promise((r) => setTimeout(r, 500));
    expect(names((await get("/api/repos", B)).json)).not.toContain("vw-org/r1");
  }, 30_000);

  it("a collaborator on another person's repository reads it from home; removing them hides it at once", async () => {
    const cy = await call<{ name: string; token: string }>(
      "POST",
      "/api/users",
      { login: "vw-cy" },
    );
    const dee = await call<{ name: string; token: string }>(
      "POST",
      "/api/users",
      { login: "vw-dee" },
    );
    await call(
      "POST",
      "/api/repos",
      { owner: "vw-cy", name: "notes" },
      as(cy.token),
    );
    const put = await SELF.fetch(
      "http://h/api/v3/repos/vw-cy/notes/collaborators/vw-dee",
      {
        method: "PUT",
        headers: as(cy.token),
        body: JSON.stringify({ permission: "push" }),
      },
    );
    expect(put.status).toBe(201);
    const D = as(dee.token);
    // Invited, and accepting (threat review H6).
    const inv = await put.json<{ id: number }>();
    await call(
      "PATCH",
      `/api/v3/user/repository_invitations/${inv.id}`,
      undefined,
      D,
    );
    const listed = await until(
      () => get("/api/repos", D),
      (r) => names(r.json).includes("vw-cy/notes"),
      "dee's repositories list cy's",
    );
    expect(
      (listed.json as { name: string; role: string }[]).find(
        (r) => r.name === "vw-cy/notes",
      )?.role,
    ).toBe("writer");
    // readableRepos() (search's) is dee's home too.
    const del = await SELF.fetch(
      "http://h/api/v3/repos/vw-cy/notes/collaborators/vw-dee",
      { method: "DELETE", headers: as(cy.token) },
    );
    expect(del.status).toBe(204);
    expect(names((await get("/api/repos", D)).json)).not.toContain(
      "vw-cy/notes",
    );
    // Fan-out: one home (dee's) read cy's repository; now none.
    const cyT = await idOf("vw-cy");
    await until(
      () => rows(cyT, "SELECT count(*) AS n FROM readers"),
      (r) => (r[0] as { n: number }).n === 0,
      "cy's tenant forgets dee",
    );
  }, 30_000);

  it("an administrator's GET /api/admin/repos is every repository, from the directory, paged by name (the instance backup)", async () => {
    const eve = await call<{ name: string; token: string }>(
      "POST",
      "/api/users",
      { login: "vw-eve" },
    );
    await call(
      "POST",
      "/api/repos",
      { owner: "vw-eve", name: "a" },
      as(eve.token),
    );
    await call(
      "POST",
      "/api/repos",
      { owner: "vw-eve", name: "b" },
      as(eve.token),
    );
    const all = await get("/api/admin/repos?after=vw-eve/&limit=1", ADMIN);
    expect(names(all.json)).toEqual(["vw-eve/a"]);
    expect(all.headers.get("link")).toMatch(/after=vw-eve%2Fa|after=vw-eve\/a/);
    expect(
      Number(all.headers.get("x-githost-subrequests")),
    ).toBeLessThanOrEqual(2);
    expect(
      names((await get("/api/admin/repos?after=vw-eve/a&limit=1", ADMIN)).json),
    ).toEqual(["vw-eve/b"]);
    expect((await get("/api/admin/repos", as(eve.token))).status).toBe(403);
  });
});

// Step 4b: GET /api/agents reads one tenant, not the Registry's grants.
describe("principals from tenants (GET /api/agents)", () => {
  type P = {
    name: string;
    repos?: { name: string; role: string }[];
    reposCount?: number;
  };
  const list = async (path: string, h: Record<string, string>) => {
    const r = await get(path, h);
    if (!Array.isArray(r.json))
      throw new Error(`${path}: ${r.status} ${JSON.stringify(r.json)}`);
    return r.json as P[];
  };
  // While the queue feeds a tenant, a member's ?org= can still be 404: wait it out as empty.
  const settle = (path: string, h: Record<string, string>) =>
    list(path, h).catch(() => [] as P[]);
  const repoNames = (ps: P[], who: string) =>
    ps.find((x) => x.name === who)?.repos?.map((r) => `${r.name}:${r.role}`);

  it("who works in my space, with roles from every source; my agents always; another space's people are its own", async () => {
    const cy = await call<{ name: string; token: string }>(
      "POST",
      "/api/users",
      { login: "pr-cy" },
    );
    const dee = await call<{ name: string; token: string }>(
      "POST",
      "/api/users",
      { login: "pr-dee" },
    );
    const eve = await call<{ name: string; token: string }>(
      "POST",
      "/api/users",
      { login: "pr-eve" },
    );
    await call("POST", "/api/users", { login: "pr-olga" });
    await call(
      "POST",
      "/api/v3/user/agents",
      { login: "pr-cybot" },
      as(cy.token),
    );
    await call(
      "POST",
      "/api/repos",
      { owner: "pr-cy", name: "notes" },
      as(cy.token),
    );
    for (const [who, tok] of [
      ["pr-dee", dee.token],
      ["pr-eve", eve.token],
    ] as const) {
      const put = await SELF.fetch(
        `http://h/api/v3/repos/pr-cy/notes/collaborators/${who}`,
        {
          method: "PUT",
          headers: as(cy.token),
          body: JSON.stringify({ permission: "push" }),
        },
      );
      expect(put.status).toBe(201);
      await call(
        "PATCH",
        `/api/v3/user/repository_invitations/${(await put.json<{ id: number }>()).id}`,
        undefined,
        as(tok),
      );
    }
    // cy's space: cy, cy's agent (no grants yet), both collaborators on notes, with their roles.
    const C = as(cy.token);
    const mine = await until(
      () => list("/api/agents", C),
      (ps) =>
        repoNames(ps, "pr-dee") !== undefined &&
        repoNames(ps, "pr-eve") !== undefined,
      "cy sees the collaborators",
    );
    expect(repoNames(mine, "pr-cy")).toEqual(["pr-cy/notes:admin"]);
    expect(repoNames(mine, "pr-cy/pr-cybot")).toEqual([]);
    expect(repoNames(mine, "pr-dee")).toEqual(["pr-cy/notes:writer"]);
    expect(mine.map((x) => x.name)).not.toContain("pr-olga");
    // dee's space: dee and the owner of what dee reads elsewhere; eve is on cy's repository, not dee's.
    const D = as(dee.token);
    const hers = await until(
      () => list("/api/agents", D),
      (ps) => (repoNames(ps, "pr-cy")?.length ?? 0) > 0,
      "dee sees cy",
    );
    expect(repoNames(hers, "pr-cy")).toEqual(["pr-cy/notes:admin"]);
    expect(hers.map((x) => x.name)).not.toContain("pr-eve");
    expect((await get("/api/agents/pr-cy", D)).status).toBe(200);
    expect((await get("/api/agents/pr-eve", D)).status).toBe(404);
    // A site administrator: every principal by name, without repositories; one principal has theirs.
    const all = await list("/api/agents?limit=100", ADMIN);
    expect(all.every((x) => x.repos === undefined)).toBe(true);
    const one = (await get<P>("/api/agents/pr-dee", ADMIN)).json;
    expect(one.repos?.map((r) => `${r.name}:${r.role}`)).toEqual([
      "pr-cy/notes:writer",
    ]);
    // …with how many repositories each reaches, as its home counted (Tenant.sendReach): cy owns
    // notes, dee reads it from cy's tenant (a view in dee's home).
    const count = (ps: P[], who: string) =>
      ps.find((x) => x.name === who)?.reposCount;
    await until(
      () => list("/api/agents?limit=100", ADMIN),
      (ps) => count(ps, "pr-cy") === 1 && count(ps, "pr-dee") === 1,
      "the administrator sees each one's count",
    );
    // The count follows a change: dee's grant goes, and dee's home counts again.
    const del = await SELF.fetch(
      "http://h/api/v3/repos/pr-cy/notes/collaborators/pr-dee",
      { method: "DELETE", headers: C },
    );
    expect(del.status).toBe(204);
    await until(
      () => list("/api/agents?limit=100", ADMIN),
      (ps) => count(ps, "pr-dee") === 0 && count(ps, "pr-cy") === 1,
      "dee's count drops to 0",
    );
  }, 30_000);

  it("?org= lists an org's people and agents for its members only; pages are bounded and resume", async () => {
    const ann = await call<{ name: string; token: string }>(
      "POST",
      "/api/users",
      { login: "pq-ann" },
    );
    const bob = await call<{ name: string; token: string }>(
      "POST",
      "/api/users",
      { login: "pq-bob" },
    );
    const out = await call<{ name: string; token: string }>(
      "POST",
      "/api/users",
      { login: "pq-out" },
    );
    await call("POST", "/api/orgs", { login: "pq-org", owners: ["pq-ann"] });
    await call(
      "PATCH",
      "/api/v3/user/memberships/orgs/pq-org",
      { state: "active" },
      as(ann.token),
    );
    await call(
      "PUT",
      "/api/v3/orgs/pq-org/memberships/pq-bob",
      { role: "member" },
      as(ann.token),
    );
    await call(
      "PATCH",
      "/api/v3/user/memberships/orgs/pq-org",
      { state: "active" },
      as(bob.token),
    );
    await call(
      "POST",
      "/api/v3/orgs/pq-org/agents",
      { login: "pq-obot" },
      as(ann.token),
    );
    const B = as(bob.token);
    const org = await until(
      () => settle("/api/agents?org=pq-org", B),
      (ps) =>
        ["pq-ann", "pq-bob", "pq-org/pq-obot"].every((n) =>
          ps.some((x) => x.name === n),
        ),
      "the org's people",
    );
    expect(org.map((x) => x.name)).not.toContain("pq-out");
    expect((await get("/api/agents?org=pq-org", as(out.token))).status).toBe(
      404,
    );
    // One at a time: each page links the next, and the pages add up to the whole list.
    const seen: string[] = [];
    let path: string | null = "/api/agents?org=pq-org&limit=1";
    for (let i = 0; path !== null && i < 20; i++) {
      const r: { json: P[]; headers: Headers } = await get<P[]>(path, B);
      seen.push(...r.json.map((x) => x.name));
      const link: string | null = r.headers.get("link");
      path = link !== null ? link.slice(1, link.indexOf(">")) : null;
    }
    expect(seen).toEqual(org.map((x) => x.name));
  }, 30_000);
});

// Private search facts (reads.md step 4, expand): /search/repositories reads the caller's home
// Tenant, whose search_fts covers the name and description of every repository they hold a role
// on, their own and those fed from other tenants. repo: merges the directory's public facts.
describe("repository search from tenants (GET /search/repositories)", () => {
  type S = {
    total_count: number;
    items: { full_name: string; description: string | null }[];
  };
  const search = async (q: string, h: Record<string, string>) => {
    const r = await get<S>(
      `/api/v3/search/repositories?q=${encodeURIComponent(q)}`,
      h,
    );
    return {
      status: r.status,
      sub: Number(r.headers.get("x-githost-subrequests")),
      json: r.json,
    };
  };
  const full = (s: S) => s.items.map((i) => i.full_name).sort();

  it("own and fed repositories by name and description; another person's private ones never; repo: reaches public ones", async () => {
    const fy = await call<{ name: string; token: string }>(
      "POST",
      "/api/users",
      { login: "fs-fy" },
    );
    const gus = await call<{ name: string; token: string }>(
      "POST",
      "/api/users",
      { login: "fs-gus" },
    );
    const hal = await call<{ name: string; token: string }>(
      "POST",
      "/api/users",
      { login: "fs-hal" },
    );
    const F = as(fy.token),
      G = as(gus.token),
      H = as(hal.token);
    await call("POST", "/api/repos", { owner: "fs-fy", name: "telescope" }, F);
    await call("POST", "/api/repos", { owner: "fs-gus", name: "lenses" }, G);
    await call("POST", "/api/repos", { owner: "fs-hal", name: "mirrors" }, H); // private, gus has no role
    await call(
      "POST",
      "/api/repos",
      { owner: "fs-hal", name: "optics", visibility: "public" },
      H,
    );
    for (const [r, d] of [
      ["fs-fy/telescope", "Star charts and optics"],
      ["fs-gus/lenses", "Ground glass optics"],
      ["fs-hal/mirrors", "Optics for mirrors"],
      ["fs-hal/optics", "Public optics notes"],
    ] as const) {
      const p = await SELF.fetch(`http://h/api/v3/repos/${r}`, {
        method: "PATCH",
        headers: as(
          r.startsWith("fs-fy")
            ? fy.token
            : r.startsWith("fs-gus")
              ? gus.token
              : hal.token,
        ),
        body: JSON.stringify({ description: d }),
      });
      expect(p.status, r).toBe(200);
    }
    const put = await SELF.fetch(
      "http://h/api/v3/repos/fs-fy/telescope/collaborators/fs-gus",
      {
        method: "PUT",
        headers: F,
        body: JSON.stringify({ permission: "pull" }),
      },
    );
    expect(put.status).toBe(201);
    await call(
      "PATCH",
      `/api/v3/user/repository_invitations/${(await put.json<{ id: number }>()).id}`,
      undefined,
      G,
    );
    // gus: his own and fy's (fed into his home), by description; never hal's.
    const s = await until(
      () => search("optics", G),
      (r) => r.json.total_count === 2,
      "gus finds his and fy's",
    );
    expect(full(s.json)).toEqual(["fs-fy/telescope", "fs-gus/lenses"]);
    expect(
      s.json.items.find((i) => i.full_name === "fs-fy/telescope")?.description,
    ).toBe("Star charts and optics");
    expect(s.sub).toBeLessThanOrEqual(3);
    expect(full((await search("telescope in:name", G)).json)).toEqual([
      "fs-fy/telescope",
    ]);
    expect((await search("charts in:name", G)).json.total_count).toBe(0);
    expect(full((await search("optics user:fs-gus", G)).json)).toEqual([
      "fs-gus/lenses",
    ]);
    // A description changes: the old words go, the new ones come.
    await call(
      "PATCH",
      "/api/v3/repos/fs-fy/telescope",
      { description: "Star charts" },
      F,
    );
    await until(
      () => search("optics", G),
      (r) => r.json.total_count === 1,
      "fy's old description dropped",
    );
    // repo: names a public repository gus holds no role on: the directory's facts, merged.
    const named = await until(
      () => search("optics repo:fs-hal/optics repo:fs-gus/lenses", G),
      (r) => r.json.total_count === 2,
      "repo: merge",
    );
    expect(full(named.json)).toEqual(["fs-gus/lenses", "fs-hal/optics"]);
    // The merge keeps the order asked for: hal's optics (the directory's) was created after gus's
    // lenses (his home's), and neither was pushed. One direction is never best match's order.
    const order = async (dir: string) => {
      const r = await get<S>(
        `/api/v3/search/repositories?q=${encodeURIComponent("optics repo:fs-hal/optics repo:fs-gus/lenses")}&sort=updated&order=${dir}`,
        G,
      );
      return r.json.items.map((i) => i.full_name);
    };
    expect(await order("desc")).toEqual(["fs-hal/optics", "fs-gus/lenses"]);
    expect(await order("asc")).toEqual(["fs-gus/lenses", "fs-hal/optics"]);
    expect((await search("optics repo:fs-hal/mirrors", G)).status).toBe(422);
    // Removing the collaborator hides fy's repository from gus's search at once.
    const rm = await SELF.fetch(
      "http://h/api/v3/repos/fs-fy/telescope/collaborators/fs-gus",
      { method: "DELETE", headers: F },
    );
    expect(rm.status).toBe(204);
    expect((await search("telescope in:name", G)).json.total_count).toBe(0);
    expect((await search("optics", { authorization: "" })).status).toBe(401);
  }, 30_000);

  it("descriptions the tenant lacks are filled from the directory's facts, a page at a time", async () => {
    const ivy = await call<{ name: string; token: string }>(
      "POST",
      "/api/users",
      { login: "fs-ivy" },
    );
    const I = as(ivy.token);
    await call(
      "POST",
      "/api/repos",
      { owner: "fs-ivy", name: "atlas", visibility: "public" },
      I,
    ); // the directory has public ones' facts
    await call(
      "PATCH",
      "/api/v3/repos/fs-ivy/atlas",
      { description: "Maps of the coast" },
      I,
    );
    await until(
      () => search("coast", I),
      (r) => r.json.total_count === 1,
      "described",
    );
    // As if written before 0005: no description in the tenant, the fill pending.
    const t = tenantStub(e, await idOf("fs-ivy"));
    await runInDurableObject(t, (_i, s) => {
      s.storage.sql.exec("UPDATE repos SET description = NULL");
      s.storage.sql.exec(
        "INSERT INTO tenant_meta (k, v) VALUES ('facts_after', '0') ON CONFLICT (k) DO UPDATE SET v = '0'",
      );
    });
    expect((await search("coast", I)).json.total_count).toBe(0);
    const s = await until(
      () => search("coast", I),
      (r) => r.json.total_count === 1,
      "filled by the alarm",
    );
    expect(s.json.items[0]?.description).toBe("Maps of the coast");
    expect(
      await runInDurableObject(
        t,
        (_i, st) =>
          st.storage.sql
            .exec("SELECT 1 FROM tenant_meta WHERE k = 'facts_after'")
            .toArray().length,
      ),
    ).toBe(0);
  }, 30_000);

  it("the directory has public repositories' facts only: privatized drops them, publicized brings them back whole", async () => {
    const jo = await call<{ name: string; token: string }>(
      "POST",
      "/api/users",
      { login: "fs-jo" },
    );
    const J = as(jo.token);
    await call(
      "POST",
      "/api/repos",
      { owner: "fs-jo", name: "comet", visibility: "public" },
      J,
    );
    await call(
      "PATCH",
      "/api/v3/repos/fs-jo/comet",
      { description: "Tails and orbits" },
      J,
    );
    const id = (await d1(
      "SELECT id FROM repos WHERE full_name_lc = 'fs-jo/comet'",
    ))!.id as number;
    const fact = () =>
      d1("SELECT description FROM repo_facts WHERE id = ?", id);
    await until(
      fact,
      (f) => f?.description === "Tails and orbits",
      "public facts in D1",
    );
    await call("PATCH", "/api/v3/repos/fs-jo/comet", { private: true }, J);
    await until(fact, (f) => f === null, "private: gone from D1");
    // Still found by its owner (their tenant has it).
    expect((await search("orbits", J)).json.total_count).toBe(1);
    await call("PATCH", "/api/v3/repos/fs-jo/comet", { private: false }, J);
    await until(
      fact,
      (f) => f?.description === "Tails and orbits",
      "public again, description resent",
    );
  }, 30_000);

  it("a tenant's backfill makes the directory forget its private repositories' facts from before", async () => {
    const kit = await call<{ name: string; token: string }>(
      "POST",
      "/api/users",
      { login: "fs-kit" },
    );
    await call(
      "POST",
      "/api/repos",
      { owner: "fs-kit", name: "vault" },
      as(kit.token),
    );
    const id = (await d1(
      "SELECT id FROM repos WHERE full_name_lc = 'fs-kit/vault'",
    ))!.id as number;
    // As if written before the contract: the private repository's facts in the directory.
    const reg = e.REGISTRY.get(e.REGISTRY.idFromName("registry"));
    await runInDurableObject(
      reg,
      (_i, s) =>
        void s.storage.sql.exec(
          "INSERT INTO repo_facts (id, name, description) VALUES (?, 'vault', 'Secret plans')",
          id,
        ),
    );
    await reg.remirror();
    while (await runDurableObjectAlarm(reg));
    await until(
      () => d1("SELECT description FROM repo_facts WHERE id = ?", id),
      (f) => f?.description === "Secret plans",
      "mirrored",
    );
    const t = tenantStub(e, await idOf("fs-kit"));
    await until(
      () =>
        runInDurableObject(t, (_i, s) =>
          s.storage.sql
            .exec("SELECT visibility FROM repos WHERE id = ?", id)
            .toArray(),
        ),
      (r) => r.length === 1,
      "the tenant has it",
    );
    await runInDurableObject(
      t,
      (_i, s) =>
        void s.storage.sql.exec(
          "INSERT INTO tenant_meta (k, v) VALUES ('private_after', '0') ON CONFLICT (k) DO UPDATE SET v = '0'",
        ),
    );
    await runDurableObjectAlarm(t);
    expect(
      await runInDurableObject(
        reg,
        (_i, s) =>
          s.storage.sql
            .exec("SELECT 1 FROM repo_facts WHERE id = ?", id)
            .toArray().length,
      ),
    ).toBe(0);
    await until(
      () => d1("SELECT 1 AS x FROM repo_facts WHERE id = ?", id),
      (f) => f === null,
      "gone from D1",
    );
    expect(
      await runInDurableObject(
        t,
        (_i, s) =>
          s.storage.sql
            .exec("SELECT 1 FROM tenant_meta WHERE k = 'private_after'")
            .toArray().length,
      ),
    ).toBe(0);
  }, 30_000);

  it("a site administrator searches public repositories and their own private ones; another's private one by repo:", async () => {
    const boss = await call<{ name: string; token: string }>(
      "POST",
      "/api/users",
      { login: "fs-boss", admin: true },
    );
    const lu = await call<{ name: string; token: string }>(
      "POST",
      "/api/users",
      { login: "fs-lu" },
    );
    const B = as(boss.token);
    await call(
      "POST",
      "/api/repos",
      { owner: "fs-boss", name: "quasar-own" },
      B,
    );
    await call(
      "POST",
      "/api/repos",
      { owner: "fs-lu", name: "quasar-pub", visibility: "public" },
      as(lu.token),
    );
    await call(
      "POST",
      "/api/repos",
      { owner: "fs-lu", name: "quasar-hid" },
      as(lu.token),
    );
    const s = await until(
      () => search("quasar in:name", B),
      (r) => r.json.total_count === 2,
      "public + own",
    );
    expect(full(s.json)).toEqual(["fs-boss/quasar-own", "fs-lu/quasar-pub"]);
    const named = await until(
      () => search("quasar repo:fs-lu/quasar-hid", B),
      (r) => r.json.total_count === 1,
      "named, from its tenant",
    );
    expect(full(named.json)).toEqual(["fs-lu/quasar-hid"]);
  }, 30_000);
});
