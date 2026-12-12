// Step 4b's GET /api/agents at scale (platform-lead's measure): one Tenant call over an org of
// 10,000 repositories, 1,000 members with the base role read, and 20 teams, stays bounded by the
// page, not the org. The timings are logged for program tenants.md; the bounds asserted are loose
// (a busy machine), the work bound exact.
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import { tenantStub } from "../src/env";
import { PRINCIPAL_REPOS_LISTED } from "../src/tenant";

const e = env as unknown as Env;
const T = 990_001;

async function seed(T: number) {
  await runInDurableObject(tenantStub(e, T), (_i, s) => {
    const sql = s.storage.sql;
    const n = (k: number, sel: string) => `WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < ${k}) ${sel}`;
    sql.exec("INSERT INTO accounts (login, id, type, bot_owner, seq) VALUES ('big', ?, 'Organization', NULL, 1)", T);
    sql.exec("INSERT INTO org_base (id, base, seq) VALUES (1, 'reader', 1)");
    sql.exec(`INSERT INTO repos (id, repo, owner, created_at) ${n(10_000, "SELECT i, printf('big/r%05d', i), 'big', 1 FROM c")}`);
    sql.exec(`INSERT INTO org_members (login, role, seq) ${n(1_000, "SELECT printf('m%04d', i), 'member', 1 FROM c")}`);
    sql.exec("INSERT INTO org_members (login, role, seq) VALUES ('boss', 'admin', 1)");
    sql.exec(`INSERT INTO teams (tid, slug, seq) ${n(20, "SELECT i, printf('t%02d', i), 1 FROM c")}`);
    // Each team: 50 members, writer on 500 repositories.
    sql.exec(`INSERT INTO team_members (tid, login, present, seq) ${n(1_000, "SELECT (i - 1) / 50 + 1, printf('m%04d', i), 1, 1 FROM c")}`);
    sql.exec(`INSERT INTO team_grants (rid, tid, role, seq) ${n(10_000, "SELECT i, (i - 1) / 500 + 1, 'writer', 1 FROM c")}`);
    // Outside collaborators with direct grants only: 200 of them, 5 repositories each.
    sql.exec(`INSERT INTO access (rid, login, role, seq) ${n(1_000, "SELECT (i * 37) % 10000 + 1, printf('x%03d', (i - 1) / 5), 'writer', 1 FROM c")}`);
  });
}

const time = async <R>(f: () => Promise<R>) => {
  const t0 = Date.now();
  const r = await f();
  return { r, ms: Date.now() - t0 };
};

describe("GET /api/agents at scale (one Tenant call)", () => {
  it("a member's page, a direct-only caller's page, and one principal stay bounded by the page", async () => {
    await seed(T);
    const stub = tenantStub(e, T);
    const member = await time(() => stub.principals({ name: "m0001", admin: false }, "", 100, null, "big"));
    const direct = await time(() => stub.principals({ name: "x007", admin: false }, "", 100, null, null));
    const one = await time(() => stub.principals({ name: "m0001", admin: false }, "", 1, "m0777", "big"));
    // Every page, a member's, to the end: each ends by the page or the work bound.
    let pages = 0;
    let worst = 0;
    let after = "";
    for (; pages < 30; pages++) {
      const pg = await time(() => stub.principals({ name: "m0001", admin: false }, after, 100, null, "big"));
      worst = Math.max(worst, pg.ms);
      if (!pg.r?.next) break;
      after = pg.r.next;
    }
    console.log(`principals-scale: member page 1 ${member.ms} ms (${member.r?.items.length} items), direct-only ${direct.ms} ms (${direct.r?.items.length} items), one ${one.ms} ms, ${pages + 1} pages, worst ${worst} ms`);
    expect(member.r!.items.length).toBe(100);
    expect(member.r!.items.every((x) => x.repos.length <= PRINCIPAL_REPOS_LISTED)).toBe(true);
    expect(one.r!.items.map((x) => x.login)).toEqual(["m0777"]);
    expect(one.r!.items[0].repos.length).toBe(100);
    // The direct-only caller sees those sharing its 5 repositories (members, by the base role; the team).
    expect(direct.r!.items.length).toBeGreaterThan(0);
    for (const ms of [member.ms, direct.ms, one.ms, worst]) expect(ms).toBeLessThan(2_000);
  }, 120_000);
});

// Private search facts (step 4): GET /search/repositories is one home-Tenant query over every
// repository the caller reads there. Its cost at a deep page (page 10 of 100) over the same org,
// half the repositories matching, by best match and by recency; and the count it answers with.
describe("GET /search/repositories at scale (one Tenant call)", () => {
  it("a member's best match and recency pages, deep ones included, stay bounded", async () => {
    const S = 990_002;
    await seed(S);
    await runInDurableObject(tenantStub(e, S), (_i, s) => {
      s.storage.sql.exec("UPDATE repos SET description = CASE WHEN id % 2 = 0 THEN 'A parser for maps ' || id ELSE 'Charts ' || id END, updated_at = id * 1000");
    });
    const stub = tenantStub(e, S);
    const q = (match: string | null, sort: string | null, offset: number) => ({
      readable: null, sort, order: "desc" as const, offset, limit: 100,
      q: { match, words: [], cols: null, repos: null, owners: null, eq: {}, ranges: {}, merge: null, people: [], labels: [], is: [], no: [], draft: null, nums: {}, invalid: [] },
    });
    const m = { name: "m0001", admin: false };
    const best1 = await time(() => stub.searchRepos(m, q('"parser"*', null, 0)));
    const best10 = await time(() => stub.searchRepos(m, q('"parser"*', null, 900)));
    const recent10 = await time(() => stub.searchRepos(m, q('"parser"*', "updated", 900)));
    const all10 = await time(() => stub.searchRepos(m, q(null, null, 900)));
    const outsider = await time(() => stub.searchRepos({ name: "nobody", admin: false }, q('"parser"*', null, 0)));
    console.log(`search-scale: best match page 1 ${best1.ms} ms, page 10 ${best10.ms} ms, recency page 10 ${recent10.ms} ms, no text page 10 ${all10.ms} ms, outsider ${outsider.ms} ms (totals ${best1.r.total}, ${all10.r.total})`);
    expect(best1.r.total).toBe(5_000);
    expect(best10.r.rows.length).toBe(100);
    expect(recent10.r.rows[0].pushed_at).toBe((10_000 - 2 * 900) * 1000);
    expect(all10.r.total).toBe(10_000);
    expect(outsider.r.total).toBe(0);
    for (const x of [best1, best10, recent10, all10, outsider]) expect(x.ms).toBeLessThan(5_000);
  }, 120_000);
});
