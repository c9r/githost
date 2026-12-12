// Tenants (program reads.md "Tenants: complete isolation", step 1): the directory says which
// tenant every account and repository belongs to, mirrored to DB_ACCOUNTS, and events carry it.
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import { repoStub } from "../src/env";
import { orgIdentity, repoIdentity } from "../src/events/emit";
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
