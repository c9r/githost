// The org resync (tenant.ts resyncTeams, tenant migration 15): a tenant's team memberships are set
// to its org Account DO's record, a page an alarm. A membership the Account doesn't list (one a
// late event resurrected before tenant migration 13) goes, and its team's repositories are
// rechecked; a row written by an event newer than the page stays; a page clears only the range it
// covers, so a resync cut between pages leaves nothing wrong.
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
  SELF,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { TEAM_PAGE_MAX } from "../src/accounts/account";
import { accountStub, tenantStub } from "../src/env";
import type { Tenant } from "../src/tenant";

const ADMIN = { authorization: "Bearer test-admin" };

async function post(
  path: string,
  body: unknown,
  headers: Record<string, string>,
) {
  const r = await SELF.fetch(`http://h${path}`, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  expect(r.status, text).toBeLessThan(300);
  return JSON.parse(text) as Record<string, unknown>;
}

const MEMBERS = TEAM_PAGE_MAX + 100;
const login = (i: number) => `u${String(i).padStart(4, "0")}`;

describe("tenant team resync", () => {
  it("sets the tenant's team memberships to the Account's, a page at a time, and rechecks the team's repositories", async () => {
    const org = "resync-org";
    const owner = await post("/api/users", { login: `${org}-owner` }, ADMIN);
    await post(
      "/api/orgs",
      { login: org, baseRole: "none" },
      { authorization: `Bearer ${String(owner.token)}` },
    );
    // The Account's record: team ops (id 1) with u0001..u0600.
    await runInDurableObject(accountStub(env, org), (_a, s) => {
      const sql = s.storage.sql;
      sql.exec(
        "INSERT INTO teams (slug, name, created_at, tid) VALUES ('ops', 'ops', 1, 1)",
      );
      sql.exec(
        `WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < ${MEMBERS})
         INSERT INTO team_members (slug, login_lc) SELECT 'ops', printf('u%04d', i) FROM c`,
      );
    });
    const T = 9101;
    const t = tenantStub(env, T);
    await runInDurableObject(t, (_t: Tenant, s) => {
      const sql = s.storage.sql;
      sql.exec(
        "INSERT INTO accounts (login, id, type, bot_owner, seq) VALUES (?, ?, 'Organization', NULL, 1)",
        org,
        T,
      );
      sql.exec(
        "INSERT INTO repos (id, repo, owner) VALUES (5, ?, ?)",
        `${org}/svc`,
        org,
      );
      sql.exec(
        "INSERT INTO team_grants (rid, tid, role, exact, seq) VALUES (5, 1, 'reader', 'read', 1)",
      );
      // The tenant's copy: half the members, plus two resurrected ones on either side of the
      // first page's range ("a0" sorts before it, "zz" after), and one an event newer than any page
      // wrote ("zz-new", seq far ahead).
      sql.exec(
        `WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < ${MEMBERS / 2})
         INSERT INTO team_members (tid, login, present, seq) SELECT 1, printf('u%04d', i), 1, 1 FROM c`,
      );
      sql.exec(
        "INSERT INTO team_members (tid, login, present, seq) VALUES (1, 'a0', 1, 1), (1, 'zz', 1, 1), (1, 'zz-new', 1, 1000000)",
      );
      sql.exec("DELETE FROM jobs");
      sql.exec("INSERT INTO jobs (kind, arg) VALUES ('teams', '')");
      return s.storage.setAlarm(Date.now());
    });
    const present = () =>
      runInDurableObject(t, (_t: Tenant, s) =>
        s.storage.sql
          .exec<{ login: string }>(
            "SELECT login FROM team_members WHERE tid = 1 AND present = 1 ORDER BY login",
          )
          .toArray()
          .map((r) => r.login),
      );
    const jobs = () =>
      runInDurableObject(t, (_t: Tenant, s) =>
        s.storage.sql
          .exec<{ kind: string; arg: string }>(
            "SELECT kind, arg FROM jobs ORDER BY id",
          )
          .toArray()
          .map((r) => `${r.kind}:${r.arg}`),
      );

    // First page: u0001..u0500. "a0" (before it) goes; "zz" (past it) stays until a page covers it.
    await runDurableObjectAlarm(t);
    let now = await present();
    expect(now).not.toContain("a0");
    expect(now).toContain("zz");
    expect(now).toContain(login(TEAM_PAGE_MAX));
    expect(now).not.toContain(login(TEAM_PAGE_MAX + 1));
    expect(await jobs()).toContain("teams:");
    // The team changed: its repository is rechecked.
    expect(await jobs()).toContain("repo:5");

    // Last page: u0501..u0600 come, "zz" goes, "zz-new" (newer than the page) stays.
    await runDurableObjectAlarm(t);
    now = await present();
    expect(now).toEqual([
      ...Array.from({ length: MEMBERS }, (_, i) => login(i + 1)),
      "zz-new",
    ]);
    expect((await jobs()).filter((j) => j.startsWith("teams:"))).toEqual([]);
  });

  it("Account.teamPage pages by (team id, login) and says when it's done", async () => {
    const org = "resync-pages";
    const owner = await post("/api/users", { login: `${org}-owner` }, ADMIN);
    await post(
      "/api/orgs",
      { login: org, baseRole: "none" },
      { authorization: `Bearer ${String(owner.token)}` },
    );
    const a = accountStub(env, org);
    await runInDurableObject(a, (_a, s) => {
      const sql = s.storage.sql;
      sql.exec(
        "INSERT INTO teams (slug, name, created_at, tid) VALUES ('b', 'b', 1, 2), ('a', 'a', 1, 1)",
      );
      sql.exec(
        "INSERT INTO team_members (slug, login_lc) VALUES ('b', 'x'), ('a', 'y'), ('a', 'x')",
      );
    });
    const one = await a.teamPage(null, 2);
    expect([one.rows, one.done]).toEqual([
      [
        { tid: 1, login: "x" },
        { tid: 1, login: "y" },
      ],
      false,
    ]);
    expect(one.seq).toBeGreaterThan(0);
    const two = await a.teamPage([1, "y"], 2);
    expect([two.rows, two.done]).toEqual([[{ tid: 2, login: "x" }], true]);
  });
});
