// The org resync (tenant.ts resyncTeams, tenant migration 15): a tenant's team memberships are set
// to its org Account DO's record, a page an alarm. A membership the Account doesn't list (one a
// late event resurrected before tenant migration 13) goes, and its team's repositories are
// rechecked; a row written by an event newer than the page stays; a page clears only the range it
// covers, so a resync cut between pages leaves nothing wrong.
import { constructed } from "./construct";
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
  SELF,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { TEAM_PAGE_MAX } from "../src/accounts/account";
import { accountStubByLogin, repoStub, tenantStub } from "../src/env";
import {
  repoIdentity,
  type OrgEvent,
  type RepoEvent,
} from "../src/events/emit";
import type { JsonObject } from "../src/json";
import { CONSUMERS } from "../src/index";
import { Q } from "../src/events/queue";
import { fakeBatch, fakeMessage } from "./batch";
import type { Repo } from "../src/repo";
import {
  CHECK_CALLS,
  CHECK_EVERY_MS,
  GAP_MS,
  type Tenant,
} from "../src/tenant";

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
    await runInDurableObject(
      await constructed(accountStubByLogin(env, org)),
      (_a, s) => {
        const sql = s.storage.sql;
        sql.exec(
          "INSERT INTO teams (slug, name, created_at, tid) VALUES ('ops', 'ops', 1, 1)",
        );
        sql.exec(
          `WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < ${MEMBERS})
         INSERT INTO team_members (slug, login_lc) SELECT 'ops', printf('u%04d', i) FROM c`,
        );
      },
    );
    const T = 9101;
    const t = tenantStub(env, T);
    await runInDurableObject(t, (_t: Tenant, s) => {
      const sql = s.storage.sql;
      // The tenant's own id, as its first ingest sets it: the org it resyncs is the one with it.
      sql.exec(
        "INSERT OR IGNORE INTO tenant_meta (k, v) VALUES ('tenant', ?)",
        String(T),
      );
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
    const a = accountStubByLogin(env, org);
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

  it("a repository whose event was lost for good is resynced from its Repo DO, even gone quiet: a lost revoke ends", async () => {
    const owner = await post("/api/users", { login: "lost-owner" }, ADMIN);
    const auth = { authorization: `Bearer ${String(owner.token)}` };
    await post(
      "/api/repos",
      { owner: "lost-owner", name: "svc", visibility: "private" },
      auth,
    );
    const rid = await runInDurableObject(
      await constructed(repoStub(env, "lost-owner/svc")),
      (_r: Repo, s) => repoIdentity(s.storage.sql)!.id!,
    );
    const t = tenantStub(env, 9102);
    const old = Date.now() - GAP_MS - 5000;
    await runInDurableObject(t, (_t: Tenant, s) => {
      const sql = s.storage.sql;
      sql.exec(
        "INSERT INTO repos (id, repo, owner, visibility) VALUES (?, 'lost-owner/svc', 'lost-owner', 'public')",
        rid,
      );
      // zed's grant; the event revoking it (seq 2) was lost, and seq 3 came: a gap, now old.
      sql.exec(
        "INSERT INTO access (rid, login, role, exact, refs, seq) VALUES (?, 'zed', 'reader', 'read', NULL, 1)",
        rid,
      );
      sql.exec("UPDATE repos SET applied_seq = 1 WHERE id = ?", rid);
      sql.exec(
        "INSERT INTO seq_early (rid, seq, at) VALUES (?, 3, ?)",
        rid,
        old,
      );
      sql.exec("DELETE FROM jobs");
      return s.storage.setAlarm(Date.now());
    });
    await runDurableObjectAlarm(t); // identity and collaborators
    await runDurableObjectAlarm(t); // team grants
    const after = await runInDurableObject(t, (_t: Tenant, s) => {
      const sql = s.storage.sql;
      return {
        zed: sql
          .exec("SELECT role FROM access WHERE rid = ? AND login = 'zed'", rid)
          .toArray(),
        repo: sql
          .exec(
            "SELECT visibility, applied_seq AS p FROM repos WHERE id = ?",
            rid,
          )
          .one(),
        jobs: sql.exec("SELECT kind, arg FROM jobs ORDER BY id").toArray(),
        early: sql.exec("SELECT 1 FROM seq_early").toArray().length,
      };
    });
    expect(after).toEqual({
      zed: [{ role: null }],
      // The Repo DO's visibility, over the tenant's stale copy; the prefix past the gap.
      repo: { visibility: "private", p: 3 },
      jobs: [{ kind: "repo", arg: String(rid) }],
      early: 0,
    });
  });

  it("a repository's last event lost is still resynced: notify's readersOf notes the seq it saw, and the corrected name reaches homes", async () => {
    const owner = await post("/api/users", { login: "last-owner" }, ADMIN);
    const auth = { authorization: `Bearer ${String(owner.token)}` };
    await post(
      "/api/repos",
      { owner: "last-owner", name: "svc2", visibility: "private" },
      auth,
    );
    const rid = await runInDurableObject(
      await constructed(repoStub(env, "last-owner/svc2")),
      (_r: Repo, s) => repoIdentity(s.storage.sql)!.id!,
    );
    const t = tenantStub(env, 9103);
    const home = tenantStub(env, 9104);
    await runInDurableObject(t, (_t: Tenant, s) => {
      const sql = s.storage.sql;
      // The tenant's copy: a stale spelling of the name (the Repo DO is addressed by the name
      // lowercased, so only case can differ) and zed's grant; the next event (seq 2) never reaches
      // it, and none comes after it, so the index alone sees no gap.
      sql.exec(
        "INSERT INTO repos (id, repo, owner, visibility, applied_seq) VALUES (?, 'Last-Owner/SVC2', 'last-owner', 'private', 1)",
        rid,
      );
      sql.exec(
        "INSERT INTO access (rid, login, role, exact, refs, seq) VALUES (?, 'zed', 'reader', 'read', NULL, 1)",
        rid,
      );
      sql.exec(
        "INSERT INTO readers (rid, login, home, role) VALUES (?, 'ann', 9104, 'read')",
        rid,
      );
    });
    await runInDurableObject(home, (_t: Tenant, s) => {
      s.storage.sql.exec(
        "INSERT INTO views (login, rid, tenant, role, at) VALUES ('ann', ?, 9103, 'read', ?)",
        rid,
        Date.now(),
      );
    });
    // notify has seq 2 (its copy of the event did arrive) and asks who reads.
    await t.readersOf([{ repo: "Last-Owner/SVC2", logins: ["zed"], seq: 2 }]);
    const old = Date.now() - GAP_MS - 5000;
    const marked = await runInDurableObject(t, async (_t: Tenant, s) => {
      const sql = s.storage.sql;
      const early = sql
        .exec("SELECT rid, seq FROM seq_early ORDER BY seq")
        .toArray();
      const alarm = await s.storage.getAlarm();
      // As if GAP_MS passed with seq 2 never applied.
      sql.exec("UPDATE seq_early SET at = ?", old);
      sql.exec("DELETE FROM jobs");
      await s.storage.setAlarm(Date.now());
      return { early, alarm: alarm !== null };
    });
    expect(marked).toEqual({ early: [{ rid, seq: 2 }], alarm: true });
    await runDurableObjectAlarm(t); // identity and collaborators
    const viewName = await runInDurableObject(home, (_t: Tenant, s) =>
      s.storage.sql
        .exec<{ repo: string }>(
          "SELECT repo FROM view_repos WHERE rid = ?",
          rid,
        )
        .toArray()
        .map((r) => r.repo),
    );
    expect(viewName).toEqual(["last-owner/svc2"]);
    await runDurableObjectAlarm(t); // team grants
    const after = await runInDurableObject(t, (_t: Tenant, s) => {
      const sql = s.storage.sql;
      return {
        zed: sql
          .exec("SELECT role FROM access WHERE rid = ? AND login = 'zed'", rid)
          .toArray(),
        repo: sql
          .exec("SELECT repo, applied_seq AS p FROM repos WHERE id = ?", rid)
          .one(),
        early: sql.exec("SELECT 1 FROM seq_early").toArray().length,
      };
    });
    expect(after).toEqual({
      zed: [{ role: null }],
      repo: { repo: "last-owner/svc2", p: 2 },
      early: 0,
    });
  });

  it("an event notify noted that the index then applies leaves no marker behind", async () => {
    const t = tenantStub(env, 9105);
    await runInDurableObject(t, (_t: Tenant, s) => {
      s.storage.sql.exec(
        "INSERT INTO repos (id, repo, owner, visibility, applied_seq) VALUES (777001, 'o/quiet', 'o', 'public', 4)",
      );
    });
    // Seen by notify first (seq 5), then applied; and one the index already has (seq 4) isn't noted.
    await t.readersOf([
      { repo: "o/quiet", logins: ["a"], seq: 5 },
      { repo: "o/quiet", logins: ["a"], seq: 4 },
    ]);
    const left = await runInDurableObject(t, (tn: Tenant, s) => {
      const before = s.storage.sql.exec("SELECT seq FROM seq_early").toArray();
      tn["applied"](777001, 5, Date.now());
      return {
        before,
        after: s.storage.sql.exec("SELECT seq FROM seq_early").toArray(),
        p: s.storage.sql
          .exec("SELECT applied_seq AS p FROM repos WHERE id = 777001")
          .one().p,
      };
    });
    expect(left).toEqual({ before: [{ seq: 5 }], after: [], p: 5 });
  });

  it("notify's marks aren't applied events: the prefix stops at one, and the event it marks moves it on", async () => {
    const t = tenantStub(env, 9106);
    await runInDurableObject(t, (_t: Tenant, s) => {
      s.storage.sql.exec(
        "INSERT INTO repos (id, repo, owner, visibility, applied_seq) VALUES (777002, 'o/marks', 'o', 'public', 5)",
      );
    });
    // notify sees 6 and 7 before the index applies either.
    await t.readersOf([
      { repo: "o/marks", logins: ["a"], seq: 6 },
      { repo: "o/marks", logins: ["a"], seq: 7 },
    ]);
    const state = await runInDurableObject(t, (tn: Tenant, s) => {
      const apply = (seq: number) => tn["applied"](777002, seq, Date.now());
      const read = () => ({
        p: s.storage.sql
          .exec<{
            p: number;
          }>("SELECT applied_seq AS p FROM repos WHERE id = 777002")
          .one().p,
        early: s.storage.sql
          .exec("SELECT seq, mark FROM seq_early ORDER BY seq")
          .toArray(),
      });
      apply(6);
      const after6 = read();
      apply(7);
      return { after6, after7: read() };
    });
    expect(state).toEqual({
      // 7 is only seen: the prefix waits at 6, and the mark stays to age if 7 is lost.
      after6: { p: 6, early: [{ seq: 7, mark: 1 }] },
      after7: { p: 7, early: [] },
    });
  });

  it("an event applied above a gap that notify had marked is an applied row, and moves the prefix when the gap fills", async () => {
    const t = tenantStub(env, 9107);
    await runInDurableObject(t, (_t: Tenant, s) => {
      s.storage.sql.exec(
        "INSERT INTO repos (id, repo, owner, visibility, applied_seq) VALUES (777003, 'o/fill', 'o', 'public', 5)",
      );
    });
    await t.readersOf([{ repo: "o/fill", logins: ["a"], seq: 7 }]);
    const state = await runInDurableObject(t, (tn: Tenant, s) => {
      const apply = (seq: number) => tn["applied"](777003, seq, Date.now());
      apply(7); // early, over notify's mark
      const marks = s.storage.sql
        .exec("SELECT seq, mark FROM seq_early ORDER BY seq")
        .toArray();
      apply(6); // the gap fills
      return {
        marks,
        p: s.storage.sql
          .exec<{
            p: number;
          }>("SELECT applied_seq AS p FROM repos WHERE id = 777003")
          .one().p,
      };
    });
    expect(state).toEqual({ marks: [{ seq: 7, mark: 0 }], p: 7 });
  });

  it("an org event lost for good resyncs the org's members, then its teams: a lost removal ends", async () => {
    const org = "lost-org";
    const owner = await post("/api/users", { login: `${org}-owner` }, ADMIN);
    const made = await post(
      "/api/orgs",
      { login: org, baseRole: "none" },
      { authorization: `Bearer ${String(owner.token)}` },
    );
    const id = Number(made.id);
    expect(id).toBeGreaterThan(0);
    const t = tenantStub(env, id);
    const old = Date.now() - GAP_MS - 5000;
    await runInDurableObject(t, (_t: Tenant, s) => {
      const sql = s.storage.sql;
      sql.exec(
        "INSERT OR IGNORE INTO tenant_meta (k, v) VALUES ('tenant', ?)",
        String(id),
      );
      sql.exec(
        "INSERT INTO accounts (login, id, type, bot_owner, seq) VALUES (?, ?, 'Organization', NULL, 1) ON CONFLICT (login) DO NOTHING",
        org,
        id,
      );
      // zed's removal from the org was lost; a later org event came: a gap, now old.
      sql.exec(
        "INSERT INTO org_members (login, role, seq) VALUES ('zed', 'member', 1) ON CONFLICT (login) DO UPDATE SET role = 'member', seq = 1",
      );
      sql.exec(
        "INSERT INTO team_members (tid, login, present, seq) VALUES (1, 'zed', 1, 1)",
      );
      sql.exec(
        "INSERT OR REPLACE INTO tenant_meta (k, v) VALUES ('org_applied', '1')",
      );
      sql.exec("INSERT INTO seq_early (rid, seq, at) VALUES (0, 3, ?)", old);
      sql.exec("DELETE FROM jobs");
      return s.storage.setAlarm(Date.now());
    });
    await runDurableObjectAlarm(t); // members
    await runDurableObjectAlarm(t); // teams
    const after = await runInDurableObject(t, (_t: Tenant, s) => {
      const sql = s.storage.sql;
      return {
        zed: sql
          .exec(
            "SELECT role, left_seq > 0 AS left FROM org_members WHERE login = 'zed'",
          )
          .one(),
        owner: sql
          .exec("SELECT role FROM org_members WHERE login = ?", `${org}-owner`)
          .toArray(),
        team: sql
          .exec("SELECT present FROM team_members WHERE login = 'zed'")
          .one(),
        resyncs: sql
          .exec(
            "SELECT kind FROM jobs WHERE kind IN ('members', 'teams', 'sync')",
          )
          .toArray(),
      };
    });
    expect(after).toEqual({
      zed: { role: null, left: 1 },
      owner: [{ role: "admin" }],
      team: { present: 0 },
      resyncs: [],
    });
  });

  it("a quiet repository whose last event was lost, which notify never saw, is caught by the periodic check", async () => {
    const owner = await post("/api/users", { login: "quiet-owner" }, ADMIN);
    const auth = { authorization: `Bearer ${String(owner.token)}` };
    await post(
      "/api/repos",
      { owner: "quiet-owner", name: "q", visibility: "private" },
      auth,
    );
    const rid = await runInDurableObject(
      await constructed(repoStub(env, "quiet-owner/q")),
      (_r: Repo, s) => repoIdentity(s.storage.sql)!.id!,
    );
    const t = tenantStub(env, 9108);
    const now = Date.now();
    await runInDurableObject(t, (_t: Tenant, s) => {
      const sql = s.storage.sql;
      // The tenant has applied nothing of the repository's events, and has a grant they ended.
      sql.exec(
        "INSERT INTO repos (id, repo, owner, visibility, applied_seq) VALUES (?, 'quiet-owner/q', 'quiet-owner', 'private', 0)",
        rid,
      );
      sql.exec(
        "INSERT INTO access (rid, login, role, exact, refs, seq) VALUES (?, 'zed', 'reader', 'read', NULL, 0)",
        rid,
      );
      sql.exec(
        "INSERT INTO tenant_meta (k, v) VALUES ('check_at', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v",
        String(now - 1),
      );
      return s.storage.setAlarm(Date.now());
    });
    await runDurableObjectAlarm(t); // the check: the Repo DO is ahead, so a mark
    const checked = await runInDurableObject(t, (_t: Tenant, s) => {
      const sql = s.storage.sql;
      const meta = (k: string) =>
        sql
          .exec<{ v: string }>("SELECT v FROM tenant_meta WHERE k = ?", k)
          .toArray()[0]?.v;
      const r = {
        marks: sql.exec("SELECT rid, mark FROM seq_early").toArray(),
        after: meta("check_after"),
        next: Number(meta("check_at")) >= now + CHECK_EVERY_MS,
      };
      // As if GAP_MS passed with nothing more from the repository.
      sql.exec("UPDATE seq_early SET at = at - ?", GAP_MS + 1000);
      return s.storage.setAlarm(Date.now()).then(() => r);
    });
    expect(checked).toEqual({
      marks: [{ rid, mark: 1 }],
      after: undefined, // one repository: the sweep is done
      next: true,
    });
    await runDurableObjectAlarm(t); // aged: resync, identity and collaborators
    await runDurableObjectAlarm(t); // team grants
    const zed = await runInDurableObject(t, (_t: Tenant, s) =>
      s.storage.sql
        .exec("SELECT role FROM access WHERE rid = ? AND login = 'zed'", rid)
        .toArray(),
    );
    expect(zed).toEqual([{ role: null }]);
  });

  it("the check pages through a tenant's repositories, CHECK_CALLS an alarm, then waits CHECK_EVERY_MS", async () => {
    const t = tenantStub(env, 9109);
    const n = CHECK_CALLS + 2;
    const now = Date.now();
    await runInDurableObject(t, (_t: Tenant, s) => {
      const sql = s.storage.sql;
      for (let i = 1; i <= n; i++)
        sql.exec(
          "INSERT INTO repos (id, repo, owner, visibility) VALUES (?, ?, 'nobody', 'public')",
          880000 + i,
          `nobody/gone-${i}`,
        );
      sql.exec(
        "INSERT INTO tenant_meta (k, v) VALUES ('check_at', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v",
        String(now - 1),
      );
      return s.storage.setAlarm(Date.now());
    });
    const cursor = () =>
      runInDurableObject(t, (_t: Tenant, s) => ({
        after:
          s.storage.sql
            .exec<{
              v: string;
            }>("SELECT v FROM tenant_meta WHERE k = 'check_after'")
            .toArray()[0]?.v ?? null,
        marks: s.storage.sql.exec("SELECT 1 FROM seq_early").toArray().length,
      }));
    await runDurableObjectAlarm(t);
    expect(await cursor()).toEqual({
      after: String(880000 + CHECK_CALLS),
      marks: 0,
    });
    await runDurableObjectAlarm(t);
    // Repositories no Repo DO answers for (gone) get no mark; the sweep ends.
    expect(await cursor()).toEqual({ after: null, marks: 0 });
    const at = await runInDurableObject(t, (_t: Tenant, s) =>
      s.storage.getAlarm(),
    );
    expect(at).not.toBeNull();
    expect(at!).toBeGreaterThanOrEqual(now + CHECK_EVERY_MS - 1000);
  });

  it("a person's tenant resyncs no org: a gap in its own account events, with another org in its accounts, writes no members", async () => {
    const org = "foreign-org";
    const owner = await post("/api/users", { login: `${org}-owner` }, ADMIN);
    const made = await post(
      "/api/orgs",
      { login: org, baseRole: "read" },
      { authorization: `Bearer ${String(owner.token)}` },
    );
    const orgId = Number(made.id);
    const person = 9110;
    const t = tenantStub(env, person);
    const old = Date.now() - GAP_MS - 5000;
    await runInDurableObject(t, (_t: Tenant, s) => {
      const sql = s.storage.sql;
      sql.exec(
        "INSERT OR IGNORE INTO tenant_meta (k, v) VALUES ('tenant', ?)",
        String(person),
      );
      sql.exec(
        "INSERT INTO accounts (login, id, type, bot_owner, seq) VALUES ('pat', ?, 'User', NULL, 1)",
        person,
      );
      // An Organization row that isn't this tenant's own (how one would get here doesn't matter).
      sql.exec(
        "INSERT INTO accounts (login, id, type, bot_owner, seq) VALUES (?, ?, 'Organization', NULL, 1) ON CONFLICT (login) DO NOTHING",
        org,
        orgId,
      );
      // Tracked from the person's own account events (as before the fix), with a gap now old.
      sql.exec(
        "INSERT OR REPLACE INTO tenant_meta (k, v) VALUES ('org_applied', '1')",
      );
      sql.exec("INSERT INTO seq_early (rid, seq, at) VALUES (0, 3, ?)", old);
      sql.exec(
        "INSERT INTO jobs (kind, arg) VALUES ('members', '') ON CONFLICT (kind, arg) DO NOTHING",
      );
      return s.storage.setAlarm(Date.now());
    });
    await runDurableObjectAlarm(t);
    await runDurableObjectAlarm(t);
    const after = await runInDurableObject(t, (_t: Tenant, s) => {
      const sql = s.storage.sql;
      return {
        members: sql.exec("SELECT login FROM org_members").toArray(),
        base: sql.exec("SELECT base FROM org_base").toArray(),
        tracked: sql
          .exec("SELECT 1 FROM tenant_meta WHERE k = 'org_applied'")
          .toArray().length,
        marks: sql.exec("SELECT 1 FROM seq_early WHERE rid = 0").toArray()
          .length,
        jobs: sql
          .exec(
            "SELECT kind FROM jobs WHERE kind IN ('members', 'teams', 'sync')",
          )
          .toArray(),
      };
    });
    expect(after).toEqual({
      members: [],
      base: [],
      tracked: 0,
      marks: 0,
      jobs: [],
    });
  });

  describe("an org's own events, tracked from its first", () => {
    const orgEvent = (
      id: number,
      login: string,
      seq: number,
      type = "ping",
      payload: JsonObject = {},
    ): OrgEvent => ({
      seq,
      id: `org:${id}:${seq}`,
      repo: null,
      organization: { id, login, tenant: id, type: "Organization" },
      type,
      action: "edited",
      actor: { id: 0, login: "o", type: "User" },
      at: new Date().toISOString(),
      payload,
    });
    const state = (t: ReturnType<typeof tenantStub>) =>
      runInDurableObject(t, (_t: Tenant, s) => {
        const sql = s.storage.sql;
        return {
          applied:
            sql
              .exec<{
                v: string;
              }>("SELECT v FROM tenant_meta WHERE k = 'org_applied'")
              .toArray()[0]?.v ?? null,
          early: sql
            .exec("SELECT seq FROM seq_early WHERE rid = 0 ORDER BY seq")
            .toArray(),
        };
      });

    it("seq 2 before seq 1: a new org tenant starts at 0, waits for 1, then moves past both", async () => {
      const T = 9120;
      const t = tenantStub(env, T);
      await t.ingest(T, [orgEvent(T, "early-org", 2)]);
      expect(await state(t)).toEqual({ applied: "0", early: [{ seq: 2 }] });
      await t.ingest(T, [
        orgEvent(T, "early-org", 1, "account", {
          account: { id: T, login: "early-org", type: "Organization" },
        }),
      ]);
      expect(await state(t)).toEqual({ applied: "2", early: [] });
    });

    it("an early removal lost (seq 2, of 1..3) resyncs the org's members, and the removed member goes", async () => {
      const org = "early-loss-org";
      const owner = await post("/api/users", { login: `${org}-owner` }, ADMIN);
      const made = await post(
        "/api/orgs",
        { login: org, baseRole: "none" },
        { authorization: `Bearer ${String(owner.token)}` },
      );
      const T = Number(made.id);
      const t = tenantStub(env, T);
      // zed's membership, whose removal (seq 2) is the event lost.
      await runInDurableObject(t, (_t: Tenant, s) => {
        s.storage.sql.exec(
          "INSERT INTO org_members (login, role, seq) VALUES ('zed', 'member', 1)",
        );
      });
      await t.ingest(T, [orgEvent(T, org, 1), orgEvent(T, org, 3)]);
      expect(await state(t)).toEqual({ applied: "1", early: [{ seq: 3 }] });
      await runInDurableObject(t, (_t: Tenant, s) => {
        s.storage.sql.exec("UPDATE seq_early SET at = at - ?", GAP_MS + 1000);
        return s.storage.setAlarm(Date.now());
      });
      await runDurableObjectAlarm(t); // aged: given up on, members resync
      await runDurableObjectAlarm(t); // then teams
      const after = await runInDurableObject(t, (_t: Tenant, s) => ({
        zed: s.storage.sql
          .exec("SELECT role FROM org_members WHERE login = 'zed'")
          .toArray(),
        own: s.storage.sql
          .exec("SELECT type FROM accounts WHERE id = ?", T)
          .toArray(),
      }));
      expect(after).toEqual({
        zed: [{ role: null }],
        own: [{ type: "Organization" }],
      });
      expect((await state(t)).applied).toBe("3");
    });
  });

  describe("the dead-letter consumer", () => {
    it("a repository event a queue gave up on is resynced at the tenant's next alarm: a lost revoke ends", async () => {
      const owner = await post("/api/users", { login: "dead-owner" }, ADMIN);
      const auth = { authorization: `Bearer ${String(owner.token)}` };
      await post(
        "/api/repos",
        { owner: "dead-owner", name: "d", visibility: "private" },
        auth,
      );
      const rid = await runInDurableObject(
        await constructed(repoStub(env, "dead-owner/d")),
        (_r: Repo, s) => repoIdentity(s.storage.sql)!.id!,
      );
      const T = 9121;
      const t = tenantStub(env, T);
      await runInDurableObject(t, (_t: Tenant, s) => {
        const sql = s.storage.sql;
        sql.exec(
          "INSERT INTO repos (id, repo, owner, visibility, applied_seq) VALUES (?, 'dead-owner/d', 'dead-owner', 'private', 0)",
          rid,
        );
        sql.exec(
          "INSERT INTO access (rid, login, role, exact, refs, seq) VALUES (?, 'zed', 'reader', 'read', NULL, 0)",
          rid,
        );
      });
      const dead: RepoEvent = {
        seq: 1,
        id: `${rid}:1`,
        repo: {
          id: rid,
          full_name: "dead-owner/d",
          visibility: "private",
          tenant: T,
        },
        type: "member",
        action: "removed",
        actor: { id: 0, login: "dead-owner", type: "User" },
        at: new Date().toISOString(),
        payload: { member: { login: "zed" } },
      };
      const m = fakeMessage(dead);
      await CONSUMERS[Q.dead]!(fakeBatch(Q.dead, [m]), env);
      expect(m.retried).toBeNull();
      await runDurableObjectAlarm(t); // aged already: resync, identity and collaborators
      await runDurableObjectAlarm(t); // team grants
      const zed = await runInDurableObject(t, (_t: Tenant, s) =>
        s.storage.sql
          .exec("SELECT role FROM access WHERE rid = ? AND login = 'zed'", rid)
          .toArray(),
      );
      expect(zed).toEqual([{ role: null }]);
    });

    it("an org's own first event, lost, still makes its tenant an org's: tracked, resynced, its own row written", async () => {
      const org = "dead-first-org";
      const owner = await post("/api/users", { login: `${org}-owner` }, ADMIN);
      const made = await post(
        "/api/orgs",
        { login: org, baseRole: "none" },
        { authorization: `Bearer ${String(owner.token)}` },
      );
      const T = Number(made.id);
      const t = tenantStub(env, T);
      await runInDurableObject(t, (_t: Tenant, s) =>
        s.storage.sql.exec(
          "INSERT OR IGNORE INTO tenant_meta (k, v) VALUES ('tenant', ?)",
          String(T),
        ),
      );
      const first: OrgEvent = {
        seq: 1,
        id: `org:${T}:1`,
        repo: null,
        organization: { id: T, login: org, tenant: T, type: "Organization" },
        type: "account",
        action: "created",
        actor: { id: 0, login: `${org}-owner`, type: "User" },
        at: new Date().toISOString(),
        payload: { account: { id: T, login: org, type: "Organization" } },
      };
      await CONSUMERS[Q.dead]!(fakeBatch(Q.dead, [fakeMessage(first)]), env);
      await runDurableObjectAlarm(t); // members
      await runDurableObjectAlarm(t); // teams
      const after = await runInDurableObject(t, (_t: Tenant, s) => {
        const sql = s.storage.sql;
        return {
          own: sql
            .exec("SELECT login, type FROM accounts WHERE id = ?", T)
            .toArray(),
          owner: sql
            .exec(
              "SELECT role FROM org_members WHERE login = ?",
              `${org}-owner`,
            )
            .toArray(),
          applied: sql
            .exec<{
              v: string;
            }>("SELECT v FROM tenant_meta WHERE k = 'org_applied'")
            .toArray()[0]?.v,
        };
      });
      expect(after).toEqual({
        own: [{ login: org, type: "Organization" }],
        owner: [{ role: "admin" }],
        applied: "1",
      });
    });
  });
});
