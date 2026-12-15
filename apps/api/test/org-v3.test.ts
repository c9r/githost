// GitHub's org writes and owner reads (rest/org-v3-ops.ts), as gh and Octokit call them. The fake
// world's org is `acceptance` (1), with one team `core` (7) granted pin (501), and one agent of its
// own, `acceptance/deployer`. Each call goes to the Domain that decides on the caller's own seal;
// these check what api sends there and the GitHub shape it answers with.
import { describe, expect, it } from "vitest";
import { API_ROUTES } from "../src/routes.ts";
import { fakeWorld, type FakeWorld } from "./fakes.ts";
import { call } from "./http.ts";

const ORG = "/api/v3/orgs/acceptance";

function bound(method: string, path: string): number {
  const r = API_ROUTES.find((x) => x.method === method && x.path === path);
  if (r === undefined) throw new Error("no route " + method + " " + path);
  return r.subrequests;
}

/** The Domain calls after the caller's: to, method, path, body. */
const domainCalls = (w: FakeWorld) =>
  w.sent
    .filter((s) => s.to === "tenant" || s.to === "account")
    .map((s) => [s.to, s.method, s.path, s.body]);

async function asPerson(
  method: string,
  path: string,
  body?: unknown,
): Promise<{ w: FakeWorld; status: number; body: unknown }> {
  const w = fakeWorld();
  const r = await call(w, method, path, {
    auth: "Bearer " + w.accounts.person.token,
    body,
  });
  return { w, status: r.status, body: r.body };
}

describe("an organization's settings and people at GitHub's paths", () => {
  it("sets the base role from default_repository_permission, and refuses other fields 422", async () => {
    const { w } = await asPerson("PATCH", ORG, {
      default_repository_permission: "none",
    });
    expect(domainCalls(w)[0]).toEqual([
      "tenant",
      "PUT",
      "/reach/base",
      { base: null },
    ]);
    expect(w.subrequests()).toBeLessThanOrEqual(
      bound("PATCH", "/api/v3/orgs/:org"),
    );
    for (const body of [
      { name: "Acme" },
      { default_repository_permission: "triage" },
    ]) {
      const r = await asPerson("PATCH", ORG, body);
      expect(r.status).toBe(422);
      expect(domainCalls(r.w)).toEqual([]);
    }
  });

  it("invites with PUT memberships, admin as the owner role, and answers GitHub's pending membership", async () => {
    const r = await asPerson("PUT", ORG + "/memberships/mona", {
      role: "admin",
    });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      state: "pending",
      role: "admin",
      user: { login: "mona" },
      organization: { login: "acceptance" },
    });
    expect(domainCalls(r.w)).toEqual([
      ["tenant", "PUT", "/reach/members/101", { role: "owner" }],
    ]);
    expect(
      (await asPerson("PUT", ORG + "/memberships/mona", { role: "owner" }))
        .status,
    ).toBe(422);
    expect((await asPerson("PUT", ORG + "/memberships/nobody")).status).toBe(
      404,
    );
  });

  it("removes a member or an agent by either path, and 404s a login that names no one", async () => {
    for (const [path, id] of [
      ["/members/mona", 101],
      ["/memberships/mona%2Fscout", 2 ** 40 + 1025],
    ] as const) {
      const r = await asPerson("DELETE", ORG + path);
      expect(domainCalls(r.w)).toEqual([
        ["tenant", "DELETE", "/reach/members/" + String(id), null],
      ]);
    }
    const none = await asPerson("DELETE", ORG + "/members/nobody");
    expect(none.status).toBe(404);
    expect(domainCalls(none.w)).toEqual([]);
  });

  it("makes a team from its name with GitHub's shape, slug from the name", async () => {
    const r = await asPerson("POST", ORG + "/teams", {
      name: "Docs & Guides",
    });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({
      slug: "docs-guides",
      name: "Docs & Guides",
      members_count: 0,
      url: "http://localhost:7800/api/v3/orgs/acceptance/teams/docs-guides",
    });
    expect(domainCalls(r.w)).toEqual([
      [
        "tenant",
        "POST",
        "/reach/teams",
        { slug: "docs-guides", name: "Docs & Guides" },
      ],
    ]);
    const missing = await asPerson("POST", ORG + "/teams", {});
    expect(missing.status).toBe(422);
    expect(missing.body).toMatchObject({ message: "name is required" });
  });

  it("adds and removes a team member by slug; someone not in the org is 422 with how to add them", async () => {
    const at = ORG + "/teams/core/memberships/";
    const put = await asPerson("PUT", at + "mona");
    expect(put.status).toBe(200);
    expect(put.body).toMatchObject({ role: "member", state: "active" });
    expect(domainCalls(put.w).at(-1)).toEqual([
      "tenant",
      "PUT",
      "/reach/teams/7/members/101",
      null,
    ]);
    const outsider = await asPerson("PUT", at + "hubot");
    expect(outsider.status).toBe(422);
    expect(JSON.stringify(outsider.body)).toContain(
      "PUT /orgs/acceptance/memberships/hubot",
    );
    const gone = await asPerson("DELETE", at + "mona");
    expect(gone.status).toBe(204);
    expect(domainCalls(gone.w).at(-1)).toEqual([
      "tenant",
      "DELETE",
      "/reach/teams/7/members/101",
      null,
    ]);
    expect(
      (await asPerson("DELETE", ORG + "/teams/nope/memberships/mona")).status,
    ).toBe(404);
  });

  it("lists a team's repositories with the team's role, Link-paged by id", async () => {
    const r = await asPerson("GET", ORG + "/teams/core/repos");
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject([
      {
        id: 501,
        full_name: "acceptance/pin",
        private: true,
        role_name: "write",
        permissions: { pull: true, push: true, admin: false },
      },
    ]);
    expect(domainCalls(r.w)).toEqual([
      ["tenant", "GET", "/reach/team-slugs/core/repos?after=0&limit=30", null],
    ]);
    const anonymous = fakeWorld();
    expect(
      (await call(anonymous, "GET", ORG + "/teams/core/repos")).status,
    ).toBe(401);
  });

  it("answers the org's plan and usage in billing.md's shape", async () => {
    const r = await asPerson("GET", ORG + "/plan");
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      account: "acceptance",
      plan: { name: "team", label: "Team" },
      period: { name: "2026-12", start: "2026-12-01T00:00:00.000Z" },
      ci_minutes: { used: 412, included: 500, refused_at: 550 },
      storage: { used_bytes: 2048, included_bytes: null },
      agents: { count: 2, included: null },
      warnings: [],
    });
    expect(domainCalls(r.w)).toEqual([["account", "GET", "/plan/usage", null]]);
  });

  it("sets an org agent's caps at its Account, core and graphql only", async () => {
    const r = await asPerson("PATCH", ORG + "/agents/deployer", {
      rate_limit: { core: 1000 },
    });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      login: "acceptance/deployer",
      rate_limit: {
        core: 1000,
        graphql: null,
        writesPerMinute: null,
        writesPerHour: null,
      },
    });
    expect(r.w.sent.find((s) => s.to === "account")).toMatchObject({
      name: "a" + String(2 ** 40 + 2049),
      method: "PUT",
      path: "/rate",
    });
    for (const body of [
      {},
      { rate_limit: { writes_per_minute: 5 } },
      { rate_limit: { core: 0 } },
    ])
      expect(
        (await asPerson("PATCH", ORG + "/agents/deployer", body)).status,
      ).toBe(422);
    expect(
      (
        await asPerson("PATCH", ORG + "/agents/scout", {
          rate_limit: null,
        })
      ).status,
    ).toBe(404);
  });
});
