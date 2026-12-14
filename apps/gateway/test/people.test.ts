// GET /api/v3/repos/:o/:r/collaborators?affiliation=all|direct|outside (4c-people, program
// tenants.md): everyone who holds a role on a repository, from every source, with where it comes
// from. Direct grants from the Repo DO; owner, org, teams and site admins from the repository's
// tenant, which has a change once the index consumer has delivered it (hence until()).
import { SELF } from "cloudflare:test";
import { assert, describe, expect, it } from "vitest";

const ADMIN = {
  authorization: "Bearer test-admin",
  "content-type": "application/json",
};
const as = (token: string) => ({
  authorization: `Bearer ${token}`,
  "content-type": "application/json",
});

async function call(
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = ADMIN,
) {
  const r = await SELF.fetch(`http://h${path}`, {
    method,
    headers,
    body: body === undefined ? null : JSON.stringify(body),
  });
  const text = await r.text();
  return {
    status: r.status,
    link: r.headers.get("link"),
    people: r.headers.get("x-githost-members"),
    json: (text !== "" ? JSON.parse(text) : null) as never as Record<
      string,
      unknown
    > &
      Person[],
  };
}
const ok = async (
  method: string,
  path: string,
  body?: unknown,
  headers?: Record<string, string>,
) => {
  const r = await call(method, path, body, headers);
  expect(
    r.status,
    `${method} ${path}: ${r.status} ${JSON.stringify(r.json)}`,
  ).toBeLessThan(300);
  return r;
};
async function user(login: string) {
  const r = await ok("POST", "/api/users", { login });
  return { login, h: as(String(r.json.token)) };
}
async function until<T>(
  f: () => Promise<T>,
  good: (v: T) => boolean,
  what: string,
): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = await f();
    if (good(v)) return v;
    if (Date.now() - t0 > 15_000)
      throw new Error(`timed out: ${what}: ${JSON.stringify(v)}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

interface Person {
  login: string;
  type: string;
  role_name: string;
  permissions: Record<string, boolean>;
  sources: { kind: string; team?: string | undefined; role_name: string }[];
  agent_owner?: { login: string; type: string | null } | null;
  ref_patterns: string[] | null;
}
/** The invitation's id in a collaborator PUT's 201. */
function invitationId(json: Record<string, unknown>): number {
  const { id } = json;
  assert(typeof id === "number", `no invitation id in ${JSON.stringify(json)}`);
  return id;
}
const brief = (ps: Person[]) =>
  ps.map((p) => [
    p.login,
    p.role_name,
    p.sources
      .map(
        (s) =>
          `${s.team !== undefined ? `${s.kind}:${s.team}` : s.kind}=${s.role_name}`,
      )
      .join(","),
  ]);

/** Invite `who` as a collaborator on `repo` and accept as `accepter` (themselves, or an agent's person). */
async function collaborator(
  repo: string,
  by: Record<string, string>,
  who: string,
  permission: string,
  accepter: Record<string, string>,
) {
  const r = await ok(
    "PUT",
    `/api/v3/repos/${repo}/collaborators/${encodeURIComponent(who)}`,
    { permission },
    by,
  );
  if (r.status === 201)
    await ok(
      "PATCH",
      `/api/v3/user/repository_invitations/${invitationId(r.json)}`,
      undefined,
      accepter,
    );
}

describe("GET /repos/:o/:r/collaborators", () => {
  it("lists every source, once per person, with the highest role; direct and outside narrow it; pages follow after", async () => {
    const ann = await user("pp-ann");
    const bob = await user("pp-bob");
    const cy = await user("pp-cy");
    const dee = await user("pp-dee");
    await ok("POST", "/api/orgs", { login: "pp-org" }, ann.h);
    await ok("PATCH", "/api/orgs/pp-org", { baseRole: "read" }, ann.h);
    await ok(
      "POST",
      "/api/repos",
      { owner: "pp-org", name: "app", visibility: "private" },
      ann.h,
    );
    // bob: a member (the base role reads), and on a team that maintains the repository.
    await ok(
      "PUT",
      "/api/orgs/pp-org/members/pp-bob",
      { role: "member" },
      ann.h,
    );
    await ok(
      "PATCH",
      "/api/v3/user/memberships/orgs/pp-org",
      { state: "active" },
      bob.h,
    );
    await ok("POST", "/api/orgs/pp-org/teams", { name: "Core" }, ann.h);
    await ok(
      "PUT",
      "/api/orgs/pp-org/teams/core/members/pp-bob",
      undefined,
      ann.h,
    );
    await ok(
      "PUT",
      "/api/repos/pp-org%2Fapp/teams/core",
      { role: "maintain" },
      ann.h,
    );
    // cy: an outside collaborator who writes, inside feature branches.
    const r = await ok(
      "PUT",
      "/api/v3/repos/pp-org/app/collaborators/pp-cy",
      { permission: "push", ref_patterns: ["refs/heads/feature/*"] },
      ann.h,
    );
    if (r.status === 201)
      await ok(
        "PATCH",
        `/api/v3/user/repository_invitations/${invitationId(r.json)}`,
        undefined,
        cy.h,
      );
    // ann's agent reads it (its person accepts for it).
    const made = await ok(
      "POST",
      "/api/v3/user/agents",
      { login: "pp-bot" },
      ann.h,
    );
    const bot = String(made.json.login);
    expect(bot).toBe("pp-ann/pp-bot");
    await collaborator("pp-org/app", ann.h, bot, "pull", ann.h);

    const list = (q: string, h = bob.h) =>
      call("GET", `/api/v3/repos/pp-org/app/collaborators${q}`, undefined, h);
    const all = await until(
      () => list(""),
      (x) =>
        x.status === 200 &&
        x.json.length === 4 &&
        x.json.some((p) => p.login === "pp-bob" && p.role_name === "maintain"),
      "every source in the tenant",
    );
    expect(brief(all.json)).toEqual([
      ["pp-ann", "admin", "org=admin"],
      [bot, "read", "direct=read"],
      ["pp-bob", "maintain", "team:core=maintain,org=read"],
      ["pp-cy", "write", "direct=write"],
    ]);
    const person = (login: string) => {
      const p = all.json.find((x) => x.login === login);
      assert(p !== undefined, `${login} not listed`);
      return p;
    };
    expect(person("pp-bob").permissions).toEqual({
      admin: false,
      maintain: true,
      push: true,
      triage: true,
      pull: true,
    });
    expect([person(bot).type, person(bot).agent_owner]).toEqual([
      "Bot",
      { login: "pp-ann", type: "User" },
    ]);
    expect(person("pp-cy").ref_patterns).toEqual(["refs/heads/feature/*"]);
    expect(person("pp-ann").agent_owner).toBeUndefined();

    expect(brief((await list("?affiliation=direct")).json), "direct").toEqual([
      [bot, "read", "direct=read"],
      ["pp-cy", "write", "direct=write"],
    ]);
    // Outside collaborators come from the tenant, which has each grant once the index delivers it
    // (the Repo DO's direct grants, above, are there at once).
    const outside = await until(
      () => list("?affiliation=outside"),
      (x) => x.status === 200 && x.json.length === 2,
      "both outside collaborators in the tenant",
    );
    expect(brief(outside.json)).toEqual([
      [bot, "read", "direct=read"],
      ["pp-cy", "write", "direct=write"],
    ]);
    expect((await list("?affiliation=members")).status).toBe(422);

    // One a page, following the Link: each person once, in order, and no next after the last.
    const seen: string[] = [];
    let next: string | null =
      "/api/v3/repos/pp-org/app/collaborators?per_page=1";
    for (let i = 0; next !== null && i < 10; i++) {
      const pg = await call(
        "GET",
        next.replace(/^https?:\/\/[^/]+/, ""),
        undefined,
        bob.h,
      );
      expect(pg.status).toBe(200);
      seen.push(...pg.json.map((p) => p.login));
      next = /<([^>]*)>; rel="next"/.exec(pg.link ?? "")?.[1] ?? null;
    }
    expect(seen).toEqual(["pp-ann", bot, "pp-bob", "pp-cy"]);

    // Someone who can't read the repository gets 404, as for the repository itself.
    expect((await list("", dee.h)).status).toBe(404);
  });

  it("a public org repository: org and team roles only to members and writers; others in it see direct grants, trimmed; an outsider, 403; anonymous, 401", async () => {
    const ivy = await user("pp-ivy");
    const jon = await user("pp-jon");
    const kit = await user("pp-kit");
    const out = await user("pp-out");
    await ok("POST", "/api/orgs", { login: "pp-porg" }, ivy.h);
    await ok("PATCH", "/api/orgs/pp-porg", { baseRole: "none" }, ivy.h);
    await ok(
      "POST",
      "/api/repos",
      { owner: "pp-porg", name: "lib", visibility: "public" },
      ivy.h,
    );
    // jon: a member whose only role here is a team's.
    await ok(
      "PUT",
      "/api/orgs/pp-porg/members/pp-jon",
      { role: "member" },
      ivy.h,
    );
    await ok(
      "PATCH",
      "/api/v3/user/memberships/orgs/pp-porg",
      { state: "active" },
      jon.h,
    );
    await ok("POST", "/api/orgs/pp-porg/teams", { name: "Docs" }, ivy.h);
    await ok(
      "PUT",
      "/api/orgs/pp-porg/teams/docs/members/pp-jon",
      undefined,
      ivy.h,
    );
    await ok(
      "PUT",
      "/api/repos/pp-porg%2Flib/teams/docs",
      { role: "write" },
      ivy.h,
    );
    // kit: an outside collaborator who triages.
    await collaborator("pp-porg/lib", ivy.h, "pp-kit", "triage", kit.h);
    const list = (h: Record<string, string>, q = "") =>
      call("GET", `/api/v3/repos/pp-porg/lib/collaborators${q}`, undefined, h);
    const full = await until(
      () => list(jon.h),
      (x) => x.status === 200 && x.json.some((p) => p.login === "pp-jon"),
      "jon through the team",
    );
    expect([full.people, brief(full.json)]).toEqual([
      "all",
      [
        ["pp-ivy", "admin", "org=admin"],
        ["pp-jon", "write", "team:docs=write"],
        ["pp-kit", "triage", "direct=triage"],
      ],
    ]);
    // In the repository but outside the org (kit's direct grant): direct grants alone, and told so.
    const seen = await list(kit.h);
    expect([seen.status, seen.people, brief(seen.json)]).toEqual([
      200,
      "trimmed",
      [["pp-kit", "triage", "direct=triage"]],
    ]);
    expect((await list(kit.h, "?affiliation=outside")).status).toBe(403);
    // Reading it only because it's public: GitHub's answer without push access (githost-product,
    // 2026-12-12).
    const outsider = await list(out.h);
    expect([outsider.status, JSON.stringify(outsider.json)]).toEqual([
      403,
      expect.stringContaining(
        '"message":"Must have push access to view repository collaborators."',
      ),
    ]);
    // A writer (kit isn't one) sees everything; so does a site administrator.
    expect((await list(ADMIN)).people).toBe("all");
    // Anonymous: 401, though the repository is public.
    expect((await list({})).status).toBe(401);
  });

  it("trimmed, a direct grantee outside the org pages full pages of direct grants, however many members the org has", async () => {
    const own = await user("pp-qown");
    await ok("POST", "/api/orgs", { login: "pp-qorg" }, own.h);
    await ok("PATCH", "/api/orgs/pp-qorg", { baseRole: "read" }, own.h);
    await ok(
      "POST",
      "/api/repos",
      { owner: "pp-qorg", name: "big", visibility: "public" },
      own.h,
    );
    // Members (more than a page), all reading it through the base role, sorting before the grants.
    for (const m of ["pp-qa1", "pp-qa2", "pp-qa3"]) {
      const u = await user(m);
      await ok(
        "PUT",
        `/api/orgs/pp-qorg/members/${m}`,
        { role: "member" },
        own.h,
      );
      await ok(
        "PATCH",
        "/api/v3/user/memberships/orgs/pp-qorg",
        { state: "active" },
        u.h,
      );
    }
    const grantees: Record<string, string>[] = [];
    for (const g of ["pp-qz1", "pp-qz2", "pp-qz3"]) {
      const u = (await user(g)).h;
      grantees.push(u);
      await collaborator("pp-qorg/big", own.h, g, "pull", u);
    }
    const [out] = grantees;
    assert(out !== undefined, "no grantee");
    const pages: string[][] = [];
    let next: string | null =
      "/api/v3/repos/pp-qorg/big/collaborators?per_page=2";
    for (let i = 0; next !== null && i < 10; i++) {
      const pg = await call(
        "GET",
        next.replace(/^https?:\/\/[^/]+/, ""),
        undefined,
        out,
      );
      expect([pg.status, pg.people]).toEqual([200, "trimmed"]);
      pages.push(pg.json.map((p) => p.login));
      next = /<([^>]*)>; rel="next"/.exec(pg.link ?? "")?.[1] ?? null;
    }
    expect(pages).toEqual([["pp-qz1", "pp-qz2"], ["pp-qz3"]]);
  });

  it("a person's public repository: its owner and direct collaborators, listed to anyone in it; not to an outsider", async () => {
    const eve = await user("pp-eve");
    const fay = await user("pp-fay");
    const gus = await user("pp-gus");
    await ok(
      "POST",
      "/api/repos",
      { owner: "pp-eve", name: "site", visibility: "public" },
      eve.h,
    );
    await collaborator("pp-eve/site", eve.h, "pp-fay", "triage", fay.h);
    const list = (q: string) =>
      call(
        "GET",
        `/api/v3/repos/pp-eve/site/collaborators${q}`,
        undefined,
        fay.h,
      );
    expect(
      (
        await call(
          "GET",
          "/api/v3/repos/pp-eve/site/collaborators",
          undefined,
          gus.h,
        )
      ).status,
    ).toBe(403);
    const all = await until(
      () => list(""),
      (x) => x.status === 200 && x.json.length === 2,
      "the owner in the tenant",
    );
    expect(brief(all.json)).toEqual([
      ["pp-eve", "admin", "owner=admin"],
      ["pp-fay", "triage", "direct=triage"],
    ]);
    // A person's repository has no org: outside is every direct grant.
    // Outside comes from the tenant alone, which has fay's grant once the index consumer delivers it:
    // `all` above can be complete before that (it merges the Repo DO's direct grants).
    const outside = await until(
      () => list("?affiliation=outside"),
      (x) => x.status === 200 && x.json.length > 0,
      "fay's grant in the tenant",
    );
    expect(brief(outside.json)).toEqual([
      ["pp-fay", "triage", "direct=triage"],
    ]);
  });
});
