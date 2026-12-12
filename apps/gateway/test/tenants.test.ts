// Tenants (program reads.md "Tenants: complete isolation", step 1): the directory says which
// tenant every account and repository belongs to, mirrored to DB_ACCOUNTS, and events carry it.
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import { indexStub, repoStub, tenantStub } from "../src/env";
import { orgIdentity, type QueueBody, repoIdentity } from "../src/events/emit";
import { indexConsumer, TENANTS_PER_BATCH } from "../src/events/queue";
import registry0004 from "../migrations/registry/0004-tenants.sql";

const e = env as unknown as Env;
const ADMIN = { authorization: "Bearer test-admin", "content-type": "application/json" };
const as = (token: string) => ({ authorization: `Bearer ${token}`, "content-type": "application/json" });
async function call<T = Record<string, unknown>>(method: string, path: string, body?: unknown, headers = ADMIN): Promise<T> {
  const r = await SELF.fetch(`http://h${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  expect(r.status, `${method} ${path}: ${r.status}`).toBeLessThan(300);
  return (await r.json()) as T;
}
const d1 = (sql: string, ...args: unknown[]) => e.DB_ACCOUNTS.prepare(sql).bind(...args).first<Record<string, unknown>>();
const idOf = async (login: string) => (await d1("SELECT id FROM accounts WHERE login_lc = ?", login.toLowerCase()))!.id as number;
const tenantOfAccount = async (login: string) => (await d1("SELECT t.tenant FROM accounts a JOIN account_tenants t ON t.id = a.id WHERE a.login_lc = ?", login.toLowerCase()))?.tenant;
const tenantOfRepo = async (full: string) => (await d1("SELECT t.tenant FROM repos r JOIN repo_tenants t ON t.id = r.id WHERE r.full_name_lc = ?", full.toLowerCase()))?.tenant;

describe("tenants in the directory", () => {
  it("people and orgs are tenants of their own; a Bot is its owner's; a repository is its owner's", async () => {
    const ann = await call<{ name: string; token: string }>("POST", "/api/users", { login: "ten-ann" });
    await call("POST", "/api/orgs", { login: "ten-org", owners: ["ten-ann"] });
    await call("POST", "/api/v3/user/agents", { login: "ten-bot" }, as(ann.token));
    await call("POST", "/api/v3/orgs/ten-org/agents", { login: "ten-obot" }, as(ann.token));
    await call("POST", "/acceptance/agents", { name: "ten-acc" });
    const ann_id = await idOf("ten-ann");
    const org_id = await idOf("ten-org");
    expect(await tenantOfAccount("ten-ann")).toBe(ann_id);
    expect(await tenantOfAccount("ten-org")).toBe(org_id);
    expect(await tenantOfAccount("ten-bot")).toBe(ann_id);
    expect(await tenantOfAccount("ten-obot")).toBe(org_id);
    expect(await tenantOfAccount("ten-acc")).toBe(await idOf("acceptance"));
    expect(await d1("SELECT kind, replicas FROM tenants WHERE id = ?", ann_id)).toEqual({ kind: "person", replicas: 0 });
    expect(await d1("SELECT kind FROM tenants WHERE id = ?", org_id)).toEqual({ kind: "org" });
    expect(await d1("SELECT 1 AS x FROM tenants WHERE id = ?", await idOf("ten-bot"))).toBeNull();

    await call("POST", "/api/repos", { owner: "ten-org", name: "r1" }, as(ann.token));
    await call("POST", "/api/repos", { owner: "ten-ann", name: "r2" }, as(ann.token));
    await call("POST", "/acceptance/repos", { name: "ten-r3", writers: ["ten-acc"], readers: [] });
    expect(await tenantOfRepo("ten-org/r1")).toBe(org_id);
    expect(await tenantOfRepo("ten-ann/r2")).toBe(ann_id);
    expect(await tenantOfRepo("acceptance/ten-r3")).toBe(await idOf("acceptance"));

    // Events carry their tenant: the repository's, and an account's own.
    for (const [full, t] of [["ten-org/r1", org_id], ["ten-ann/r2", ann_id]] as const)
      expect(await runInDurableObject(repoStub(e, full), (_i, s) => repoIdentity(s.storage.sql)?.tenant)).toBe(t);
    const acct = (login: string) => e.ACCOUNT.get(e.ACCOUNT.idFromName(login));
    expect(await runInDurableObject(acct("ten-org"), (_i, s) => orgIdentity(s.storage.sql)?.tenant)).toBe(org_id);
    expect(await runInDurableObject(acct("ten-obot"), (_i, s) => orgIdentity(s.storage.sql)?.tenant)).toBe(org_id);

    // A deleted repository leaves the directory, tenant row and all.
    const del = await SELF.fetch("http://h/api/v3/repos/ten-ann/r2", { method: "DELETE", headers: as(ann.token) });
    expect(del.status).toBe(204);
    expect(await tenantOfRepo("ten-ann/r2")).toBeUndefined();
  });

  it("the migration gives accounts and repositories from before tenants theirs (and is safe to run again)", async () => {
    const reg = e.REGISTRY.get(e.REGISTRY.idFromName("ten-backfill"));
    const rows = await runInDurableObject(reg, (_i, s) => {
      const sql = s.storage.sql;
      sql.exec("INSERT INTO accounts (login_lc, login, type, owner, created_at) VALUES ('u', 'u', 'User', NULL, 0), ('b', 'b', 'Bot', 'U', 0), ('lost', 'lost', 'Bot', 'gone', 0)");
      sql.exec("INSERT INTO repos (full_name_lc, owner, name, handle, created_at) VALUES ('u/x', 'u', 'x', 'u/x', 0), ('b/y', 'b', 'y', 'b/y', 0)");
      sql.exec("DELETE FROM account_tenants; DELETE FROM repo_tenants; DELETE FROM tenants");
      sql.exec(registry0004);
      sql.exec(registry0004);
      return {
        accounts: sql.exec("SELECT a.login, t.tenant = (SELECT id FROM accounts WHERE login = ?) AS own_u, t.tenant = a.id AS own FROM accounts a JOIN account_tenants t ON t.id = a.id ORDER BY a.login", "u").toArray(),
        repos: sql.exec("SELECT r.handle, t.tenant = (SELECT id FROM accounts WHERE login = 'u') AS u FROM repos r JOIN repo_tenants t ON t.id = r.id ORDER BY r.handle").toArray(),
        tenants: sql.exec("SELECT a.login, k.kind FROM tenants k JOIN accounts a ON a.id = k.id ORDER BY a.login").toArray(),
      };
    });
    expect(rows.accounts).toEqual([
      { login: "acceptance", own_u: 0, own: 1 },
      { login: "b", own_u: 1, own: 0 },
      { login: "lost", own_u: 0, own: 1 },
      { login: "u", own_u: 1, own: 1 },
    ]);
    expect(rows.repos).toEqual([{ handle: "b/y", u: 1 }, { handle: "u/x", u: 1 }]);
    expect(rows.tenants).toEqual([{ login: "acceptance", kind: "org" }, { login: "lost", kind: "person" }, { login: "u", kind: "person" }]);
  });
});

// Step 2: each tenant's index, written by the `index` consumer and backfilled from the Index.
const ev = (rid: number, full: string, seq: number, type: string, action: string | null, payload: Record<string, unknown>, tenant?: number) =>
  ({ seq, id: `${rid}:${seq}`, repo: { id: rid, full_name: full, visibility: "private", ...(tenant ? { tenant } : {}) }, type, action, actor: { id: 5, login: "mo", type: "User" }, at: new Date().toISOString(), payload }) as unknown as QueueBody;
const orgEv = (id: number, login: string, seq: number, type: string, action: string, payload: Record<string, unknown>) =>
  ({ seq, id: `org:${id}:${seq}`, repo: null, organization: { id, login }, type, action, actor: { id: 0, login: "o", type: "User" }, at: new Date().toISOString(), payload }) as unknown as QueueBody;
const state = (rid: number, full: string, v: number) =>
  ({ type: "githost.state", id: `s${rid}:${v}`, v, repo: { id: rid, full_name: full, visibility: "private" }, summary: { head: "main", refs: v, updatedAt: v, lastPush: null, openReviews: 1 }, reviews: [{ kind: "pull", id: 1, state: "open", updated_at: v, data: { title: `t${v}` } }] }) as unknown as QueueBody;
const rows = (t: number, sql: string) => runInDurableObject(tenantStub(e, t), (_i, s) => s.storage.sql.exec(sql).toArray());
function batchOf(bodies: QueueBody[]) {
  const retried: QueueBody[] = [];
  const messages = bodies.map((body) => ({ id: crypto.randomUUID(), timestamp: new Date(), body, attempts: 1, ack() {}, retry: () => retried.push(body) }));
  return { batch: { queue: "githost-index", messages, ackAll() {}, retryAll() {} } as unknown as MessageBatch<QueueBody>, retried };
}

describe("each tenant's index", () => {
  it("ingest keeps the tenant's repositories, grants, members, teams, feed and reviews, by repository id", async () => {
    const T = 7101;
    const full = "tx/feed";
    await tenantStub(e, T).ingest(T, [
      orgEv(T, "tx", 1, "account", "created", { account: { id: T, login: "tx", type: "Organization" }, site_admin: false }),
      orgEv(T, "tx", 2, "organization", "member_added", { membership: { user: { login: "mo" }, role: "admin" } }),
      orgEv(T, "tx", 3, "team", "created", { team: { id: 4, slug: "core" } }),
      orgEv(T, "tx", 4, "membership", "added", { scope: "team", team: { id: 4 }, member: { login: "tia" } }),
      ev(31, full, 1, "repository", "created", { collaborators: [{ login: "mo", role: "admin", refs: null }] }),
      ev(31, full, 2, "member", "added", { member: { login: "rob" }, role: "read" }),
      ev(31, full, 3, "team", "added_to_repository", { team: { id: 4, permission: "push" } }),
      ev(31, full, 4, "push", null, { ref: "refs/heads/main", before: "a".repeat(40), after: "b".repeat(40) }),
      state(31, full, 2),
      state(31, full, 1),
    ]);
    expect(await rows(T, "SELECT id, repo, owner, refs, state_v, seen_seq, deleted FROM repos")).toEqual([{ id: 31, repo: full, owner: "tx", refs: 2, state_v: 2, seen_seq: 4, deleted: 0 }]);
    expect(await rows(T, "SELECT login, role FROM access ORDER BY login")).toEqual([{ login: "mo", role: "admin" }, { login: "rob", role: "reader" }]);
    expect(await rows(T, "SELECT login, role FROM org_members")).toEqual([{ login: "mo", role: "admin" }]);
    expect(await rows(T, "SELECT base FROM org_base")).toEqual([{ base: "reader" }]);
    expect(await rows(T, "SELECT tid, login, present FROM team_members")).toEqual([{ tid: 4, login: "tia", present: 1 }]);
    expect(await rows(T, "SELECT rid, tid, role FROM team_grants")).toEqual([{ rid: 31, tid: 4, role: "writer" }]);
    expect(await rows(T, "SELECT tenant, rid, type FROM feed ORDER BY seq")).toEqual([{ tenant: T, rid: 31, type: "team" }, { tenant: T, rid: 31, type: "ref.updated" }]);
    expect(await rows(T, "SELECT number, v, json_extract(data, '$.title') AS title FROM review_index")).toEqual([{ number: 1, v: 2, title: "t2" }]);
    // A replay changes nothing; a deleted repository stays deleted, its grants and reviews gone.
    await tenantStub(e, T).ingest(T, [ev(31, full, 4, "push", null, { ref: "refs/heads/main" }), ev(31, full, 5, "repository", "deleted", {}), ev(31, full, 6, "member", "added", { member: { login: "late" }, role: "read" })]);
    expect(await rows(T, "SELECT count(*) AS n FROM feed")).toEqual([{ n: 2 }]);
    expect(await rows(T, "SELECT deleted FROM repos WHERE id = 31")).toEqual([{ deleted: 1 }]);
    expect(await rows(T, "SELECT count(*) AS n FROM access")).toEqual([{ n: 0 }]);
  });

  it("the index consumer routes each message to its tenant: carried, or its owner's from the directory; at most TENANTS_PER_BATCH a run", async () => {
    await call("POST", "/api/users", { login: "tr-own" });
    const owner = await idOf("tr-own");
    const carriedTenants = Array.from({ length: TENANTS_PER_BATCH }, (_, i) => 7200 + i);
    const bodies = [
      ...carriedTenants.map((t, i) => ev(7300 + i, `tc${i}/r`, 1, "repository", "created", { collaborators: [] }, t)),
      // Not carried (a DO from before tenants): its owner's, from DB_ACCOUNTS.
      ev(7400, "tr-own/r", 1, "repository", "created", { collaborators: [] }),
      // An owner the directory doesn't have: the Index's alone.
      ev(7401, "tr-nobody/r", 1, "repository", "created", { collaborators: [] }),
    ];
    const { batch, retried } = batchOf(bodies);
    await indexConsumer(batch, e);
    // Six tenants were written; the seventh (tr-own's) comes back for the next run.
    expect(retried.map((b) => (b as { repo: { id: number } }).repo.id)).toEqual([7400]);
    for (const [i, t] of carriedTenants.entries()) expect(await rows(t, "SELECT id FROM repos")).toEqual([{ id: 7300 + i }]);
    const again = batchOf(retried);
    await indexConsumer(again.batch, e);
    expect(again.retried).toEqual([]);
    expect(await rows(owner, "SELECT id, repo FROM repos")).toEqual([{ id: 7400, repo: "tr-own/r" }]);
    // The Index had every message once.
    const ix = await runInDurableObject(indexStub(e), (_i, s) => s.storage.sql.exec<{ id: number }>("SELECT id FROM repos WHERE id BETWEEN 7300 AND 7401 ORDER BY id").toArray().map((r) => r.id));
    expect(ix).toEqual([...carriedTenants.map((_, i) => 7300 + i), 7400, 7401]);
  });

  it("the backfill copies the Index's rows to each tenant, by owner, in bounded pages, without undoing newer writes", async () => {
    const boss = await call<{ name: string; token: string }>("POST", "/api/users", { login: "tb-boss" });
    await call("POST", "/api/orgs", { login: "tb-org", owners: ["tb-boss"] });
    const T = await idOf("tb-org");
    const B = await idOf("tb-boss");
    void boss;
    const full = "tb-org/old";
    await indexStub(e).ingest([
      orgEv(T, "tb-org", 1, "organization", "member_added", { membership: { user: { login: "mem" }, role: "member" } }),
      ev(7501, full, 1, "repository", "created", { collaborators: [{ login: "rob", role: "write", refs: null }] }),
      ev(7501, full, 2, "push", null, { ref: "refs/heads/main" }),
      state(7501, full, 3),
      ev(7502, "tb-boss/mine", 1, "repository", "created", { collaborators: [] }),
    ]);
    // A newer state already reached the tenant: the backfill's older copy doesn't undo it.
    await tenantStub(e, T).ingest(T, [state(7501, full, 5)]);
    await indexStub(e).restartTenantBackfill();
    for (let i = 0; i < 50 && (await indexStub(e).tenantBackfill()).left; i++);
    expect((await indexStub(e).tenantBackfill()).left).toBe(false);
    expect(await rows(T, "SELECT id, repo, state_v, refs FROM repos WHERE id = 7501")).toEqual([{ id: 7501, repo: full, state_v: 5, refs: 5 }]);
    expect(await rows(T, "SELECT login, role FROM access WHERE rid = 7501")).toEqual([{ login: "rob", role: "writer" }]);
    expect(await rows(T, "SELECT login, role FROM org_members WHERE login = 'mem'")).toEqual([{ login: "mem", role: "member" }]);
    expect(await rows(T, "SELECT rid, type FROM feed WHERE rid = 7501")).toEqual([{ rid: 7501, type: "ref.updated" }]);
    expect(await rows(T, "SELECT v FROM review_index WHERE rid = 7501")).toEqual([{ v: 5 }]);
    expect(await rows(B, "SELECT id FROM repos WHERE id = 7502")).toEqual([{ id: 7502 }]);
    expect(await rows(T, "SELECT id FROM repos WHERE id = 7502")).toEqual([]);
  });
});
