// A repository's team grants past any page (repo/access.ts teamGrants): authorization reads the
// grants of the caller's own teams by id, so a role granted only through the 501st team is the
// caller's. And the lists that were capped at 500 page through every row: the org's teams, a
// team's members, an account's orgs, a repository's teams and its direct collaborators.
import { constructed } from "./construct";
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { subjectHere } from "../src/auth/authorize";
import { roleOf } from "../src/auth/can";
import { accountStubByLogin, repoStub } from "../src/env";
import type { Repo } from "../src/repo";
import { teamGrants } from "../src/repo/access";

const ADMIN = { authorization: "Bearer test-admin" };

async function call<T = unknown>(
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = ADMIN,
) {
  const res = await SELF.fetch(`http://h${path}`, {
    method,
    headers: {
      ...headers,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : null,
  });
  const text = await res.text();
  return {
    status: res.status,
    link: res.headers.get("link"),
    json: (text !== "" ? JSON.parse(text) : null) as T,
  };
}

async function ok<T = unknown>(
  method: string,
  path: string,
  body: unknown,
  headers: Record<string, string>,
) {
  const r = await call<T>(method, path, body, headers);
  expect(r.status, `${method} ${path}: ${JSON.stringify(r.json)}`).toBeLessThan(
    300,
  );
  return r.json;
}

async function user(login: string) {
  const r = await call<{ token: string }>("POST", "/api/users", { login });
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  return { login, auth: { authorization: `Bearer ${r.json.token}` } };
}

/** Invite `who` to `org` as a member and accept as them (threat review H6). */
async function join(
  org: string,
  who: { login: string; auth: Record<string, string> },
  by: Record<string, string>,
) {
  await ok(
    "PUT",
    `/api/orgs/${org}/members/${who.login}`,
    { role: "member" },
    by,
  );
  await ok(
    "PATCH",
    `/api/v3/user/memberships/orgs/${org}`,
    { state: "active" },
    who.auth,
  );
}

/** Rows 1..k for an INSERT … SELECT (the CTE as principals-scale.test.ts seeds). */
const upTo = (k: number, sel: string) =>
  `WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < ${k}) ${sel}`;

/** Every item of a v3 list, following its Link's next from `path`; and how many pages it took. */
async function all<T>(path: string, auth: Record<string, string>) {
  const items: T[] = [];
  let next: string | null = `http://h${path}`;
  let pages = 0;
  while (next !== null) {
    const u: URL = new URL(next);
    const r = await call<T[]>("GET", u.pathname + u.search, undefined, auth);
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    items.push(...r.json);
    pages++;
    next = /<([^>]*)>; rel="next"/.exec(r.link ?? "")?.[1] ?? null;
    expect(pages).toBeLessThan(20);
  }
  return { items, pages };
}

/**
 * An org with a private repository, and 500 teams before the one that matters, each granted
 * `read` on it: made in the Account DO and the Repo DO directly, in one statement each, as
 * createTeam and setTeamGrant would (ids 1..500, slugs t0001..t0500).
 */
async function seed(org: string) {
  const owner = await user(`${org}-owner`);
  await ok("POST", "/api/orgs", { login: org, baseRole: "none" }, owner.auth);
  await ok(
    "POST",
    "/api/repos",
    { owner: org, name: "svc", visibility: "private" },
    owner.auth,
  );
  await runInDurableObject(
    await constructed(accountStubByLogin(env, org)),
    (_i, s) => {
      const sql = s.storage.sql;
      sql.exec(
        `INSERT INTO teams (slug, name, created_at, tid) ${upTo(500, "SELECT printf('t%04d', i), printf('T%04d', i), 1, i FROM c")}`,
      );
      sql.exec(
        "INSERT INTO counters (k, v) VALUES ('next_team', 500) ON CONFLICT (k) DO UPDATE SET v = 500",
      );
    },
  );
  await runInDurableObject(
    await constructed(repoStub(env, `${org}/svc`)),
    (_i, s) => {
      s.storage.sql.exec(
        `INSERT INTO team_grants (slug, role, team_id) ${upTo(500, "SELECT printf('t%04d', i), 'read', i FROM c")}`,
      );
    },
  );
  return owner;
}

describe("team grants past 500", () => {
  it("a member of only the 501st team granted on the repository gets that team's role", async () => {
    const org = "tg-org";
    const owner = await seed(org);
    const mem = await user("tg-mem");
    await join(org, mem, owner.auth);
    // The 501st team, made and granted as anyone would: last by id, by slug and by row.
    await ok("POST", `/api/orgs/${org}/teams`, { name: "zz-last" }, owner.auth);
    await ok(
      "PUT",
      `/api/orgs/${org}/teams/zz-last/members/${mem.login}`,
      undefined,
      owner.auth,
    );
    await ok(
      "PUT",
      `/api/repos/${org}%2Fsvc/teams/zz-last`,
      { role: "write" },
      owner.auth,
    );

    // authorize(): the repository's GET reports the role the team gives (asked fresh).
    const repo = await call<{
      permissions: Record<string, boolean>;
      role_name: string;
    }>("GET", `/api/v3/repos/${org}/svc`, undefined, mem.auth);
    expect(repo.status, JSON.stringify(repo.json)).toBe(200);
    expect(repo.json.permissions).toMatchObject({ pull: true, push: true });
    // A write the team's role allows: an issue (can() on issues:write through authorize()).
    expect(
      (
        await call(
          "POST",
          `/api/v3/repos/${org}/svc/issues`,
          { title: "from the 501st team" },
          mem.auth,
        )
      ).status,
    ).toBe(201);
    // The role from every source for a login (roleOfLogin: the Repo DO's access()).
    const perm = await call<{ role_name: string }>(
      "GET",
      `/api/v3/repos/${org}/svc/collaborators/${mem.login}/permission`,
      undefined,
      owner.auth,
    );
    expect(perm.json.role_name).toBe("write");
    // The policy holds the grants of the caller's teams only, by team id.
    const a = await (
      await constructed(repoStub(env, `${org}/svc`))
    ).access(mem.login, true);
    expect(a.part?.teams).toEqual({ "501": "write" });
    // The owner, in no team, carries none.
    const o = await (
      await constructed(repoStub(env, `${org}/svc`))
    ).access(owner.login, true);
    expect(o.part?.teams).toEqual({});

    // Inside the Repo DO (subjectHere: search and hand-back): the same role.
    await runInDurableObject(
      await constructed(repoStub(env, `${org}/svc`)),
      async (r: Repo, s) => {
        const sql = s.storage.sql;
        const part = r.policy(mem.login);
        const h = await subjectHere(
          (ow, l) => r.ownerFacts(ow, l, true),
          (ids) => teamGrants(sql, ids),
          part,
          {
            subject: {
              id: 1,
              login: mem.login,
              type: "User",
              siteAdmin: false,
              owner: null,
              orgs: {},
              chain: [],
              token: null,
            },
            job: null,
            meter: null,
          },
        );
        expect(h.policy === null ? null : roleOf(h.subject, h.policy)).toBe(
          "write",
        );
      },
    );
  });

  it("lists page through every row: the org's teams, a repository's teams, a team's members, an account's orgs", async () => {
    const org = "tp-org";
    const owner = await seed(org);
    await ok("POST", `/api/orgs/${org}/teams`, { name: "zz-last" }, owner.auth);
    await ok(
      "PUT",
      `/api/repos/${org}%2Fsvc/teams/zz-last`,
      { role: "write" },
      owner.auth,
    );

    // The org's teams, by page and by the Link's next.
    const teams = await all<{ slug: string }>(
      `/api/v3/orgs/${org}/teams?per_page=100`,
      owner.auth,
    );
    expect(teams.pages).toBe(6);
    expect(teams.items).toHaveLength(501);
    expect(new Set(teams.items.map((t) => t.slug)).size).toBe(501);
    expect(teams.items.at(-1)?.slug).toBe("zz-last");
    // GitHub's page alone reaches past 500 too.
    const p6 = await call<{ slug: string }[]>(
      "GET",
      `/api/v3/orgs/${org}/teams?per_page=100&page=6`,
      undefined,
      owner.auth,
    );
    expect(p6.json.map((t) => t.slug)).toEqual(["zz-last"]);
    expect(p6.link).not.toContain('rel="next"');
    // The legacy list pages `after` the last slug.
    const legacy = await call<{ slug: string }[]>(
      "GET",
      `/api/orgs/${org}/teams?after=t0500`,
      undefined,
      owner.auth,
    );
    expect(legacy.json.map((t) => t.slug)).toEqual(["zz-last"]);
    // The org's GET lists the first 500, and says there are more.
    const o = await call<{ teams: unknown[]; teamsMore?: boolean }>(
      "GET",
      `/api/orgs/${org}`,
      undefined,
      owner.auth,
    );
    expect([o.json.teams.length, o.json.teamsMore]).toEqual([500, true]);
    // A team past 500 is found by its slug.
    expect(
      (
        await call(
          "GET",
          `/api/v3/orgs/${org}/teams/zz-last`,
          undefined,
          owner.auth,
        )
      ).status,
    ).toBe(200);

    // The repository's teams: every grant, the 501st's role too.
    const granted = await all<{ slug: string; role_name: string }>(
      `/api/v3/repos/${org}/svc/teams?per_page=100`,
      owner.auth,
    );
    expect(granted.items).toHaveLength(501);
    expect(granted.items.at(-1)).toMatchObject({
      slug: "zz-last",
      role_name: "write",
    });

    // A team's members: 501 of the org's members on one team.
    await runInDurableObject(
      await constructed(accountStubByLogin(env, org)),
      (_i, s) => {
        const sql = s.storage.sql;
        sql.exec(
          `INSERT INTO members (login_lc, login, role) ${upTo(501, "SELECT printf('tp-m%04d', i), printf('tp-m%04d', i), 'member' FROM c")}`,
        );
        sql.exec(
          `INSERT INTO team_members (slug, login_lc) ${upTo(501, "SELECT 't0001', printf('tp-m%04d', i) FROM c")}`,
        );
      },
    );
    const members = await all<{ login: string }>(
      `/api/v3/orgs/${org}/teams/t0001/members?per_page=100`,
      owner.auth,
    );
    expect(members.items).toHaveLength(501);
    expect(members.items.at(-1)?.login).toBe("tp-m0501");
    const legacyMembers = await call<{ login: string }[]>(
      "GET",
      `/api/orgs/${org}/teams/t0001/members?after=tp-m0500`,
      undefined,
      owner.auth,
    );
    expect(legacyMembers.json.map((m) => m.login)).toEqual(["tp-m0501"]);

    // An account's orgs: 501 memberships on its own Account DO.
    const many = await user("tp-many");
    await runInDurableObject(
      await constructed(accountStubByLogin(env, many.login)),
      (_i, s) => {
        s.storage.sql.exec(
          `INSERT INTO memberships (org_lc, org, role) ${upTo(501, "SELECT printf('tp-o%04d', i), printf('tp-o%04d', i), 'member' FROM c")}`,
        );
      },
    );
    const orgs = await all<{ login: string }>(
      "/api/v3/user/orgs?per_page=100",
      many.auth,
    );
    expect(orgs.items).toHaveLength(501);
    expect(orgs.items.at(-1)?.login).toBe("tp-o0501");
    const memberships = await all<{ organization: { login: string } }>(
      "/api/v3/user/memberships/orgs?state=active&per_page=100",
      many.auth,
    );
    expect(memberships.items).toHaveLength(501);
    // And one membership past 500, by its org.
    expect(
      (
        await call(
          "GET",
          "/api/v3/user/memberships/orgs/tp-o0501",
          undefined,
          many.auth,
        )
      ).status,
    ).toBe(200);
  });

  it("a repository's direct collaborators page through every grant, and each past 500 is assignable", async () => {
    const org = "tc-org";
    const owner = await seed(org);
    // 501 accounts (the directory's read copy) with a direct grant each, past the old 500.
    await env.accounts
      .prepare(
        `INSERT INTO accounts (id, login_lc, login, type, created_at) ${upTo(501, "SELECT 7700000 + i, printf('tc-c%04d', i), printf('tc-c%04d', i), 'User', 1 FROM c")}`,
      )
      .run();
    await runInDurableObject(
      await constructed(repoStub(env, `${org}/svc`)),
      (_i, s) => {
        s.storage.sql.exec(
          `INSERT INTO collaborators (login_lc, login, type, role, refs, account_id) ${upTo(501, "SELECT printf('tc-c%04d', i), printf('tc-c%04d', i), 'User', 'write', NULL, 7700000 + i FROM c")}`,
        );
      },
    );
    const direct = await all<{ login: string }>(
      `/api/v3/repos/${org}/svc/collaborators?affiliation=direct&per_page=100`,
      owner.auth,
    );
    expect(direct.items).toHaveLength(501);
    expect(direct.items.at(-1)?.login).toBe("tc-c0501");
    // Every source: the direct grants merged with the org's, the 501st among them.
    const every = await all<{ login: string }>(
      `/api/v3/repos/${org}/svc/collaborators?per_page=100`,
      owner.auth,
    );
    expect(every.items.map((x) => x.login)).toContain("tc-c0501");

    // Assignable: the 501st collaborator is (a point lookup, not a capped list).
    expect(
      (
        await call(
          "GET",
          `/api/v3/repos/${org}/svc/assignees/tc-c0501`,
          undefined,
          owner.auth,
        )
      ).status,
    ).toBe(204);
    const issue = await ok<{ number: number }>(
      "POST",
      `/api/v3/repos/${org}/svc/issues`,
      { title: "for the 501st" },
      owner.auth,
    );
    const assigned = await call<{ assignees: { login: string }[] }>(
      "POST",
      `/api/v3/repos/${org}/svc/issues/${issue.number}/assignees`,
      { assignees: ["tc-c0501"] },
      owner.auth,
    );
    expect(assigned.status, JSON.stringify(assigned.json)).toBe(201);
    expect(assigned.json.assignees.map((x) => x.login)).toContain("tc-c0501");
    // The assignees list: every collaborator, and the caller (not one) last.
    const assignees = await all<{ login: string }>(
      `/api/v3/repos/${org}/svc/assignees?per_page=100`,
      owner.auth,
    );
    expect(assignees.items).toHaveLength(502);
    expect(assignees.items.at(-1)?.login).toBe(owner.login);
    // The repository's GET (/api/repos) shows the first 500 and says there are more.
    const legacy = await call<{ grants: unknown[]; grantsMore?: boolean }>(
      "GET",
      `/api/repos/${org}%2Fsvc`,
      undefined,
      owner.auth,
    );
    expect([legacy.json.grants.length, legacy.json.grantsMore]).toEqual([
      500,
      true,
    ]);
  });
});
