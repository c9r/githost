// GitHub's org writes and owner reads (rest/org-v3-ops.ts), as gh and Octokit call them. The fake
// world's org is `acceptance` (1), with one team `core` (7) granted pin (501), and one agent of its
// own, `acceptance/deployer`. Each call goes to the Domain that decides on the caller's own seal;
// these check what api sends there and the GitHub shape it answers with. The person calling is
// hubot (102), whom the fake directory doesn't name: their login reads "ghost", so these match ids.
import type { Reach } from "@githost/repo/tenant";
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
      { billing_email: "pay@example.com" },
      { name: "Acme", members_can_create_repositories: true },
      { description: "Ours", default_repository_permission: "triage" },
      { name: 7 },
    ]) {
      const r = await asPerson("PATCH", ORG, body);
      expect(r.status, JSON.stringify(body)).toBe(422);
      // Nothing changes when any field is refused.
      expect(domainCalls(r.w)).toEqual([]);
    }
    const named = await asPerson("PATCH", ORG, {
      billing_email: "x",
      company: "y",
    });
    expect(String(Reflect.get(Object(named.body), "message"))).toMatch(
      /^Validation Failed: billing_email isn't kept .*; company isn't kept/,
    );
    const fixed = await asPerson("PATCH", ORG, {
      members_can_create_repositories: true,
    });
    expect(String(Reflect.get(Object(fixed.body), "message"))).toContain(
      "members_can_create_repositories can only be false: only an organization's owners make its repositories",
    );
  });

  it("sets the name and description at the organization's Account, and takes back the fixed settings as they read", async () => {
    const { w } = await asPerson("PATCH", ORG, {
      name: "Acceptance",
      description: "Where the battery runs",
      default_repository_permission: "read",
      members_can_create_repositories: false,
      members_allowed_repository_creation_type: "none",
    });
    // The answer is getOrg's, which this fake's Tenant can't serve (tests/api/org-edit.ts reads it).
    expect(domainCalls(w).slice(0, 2)).toEqual([
      [
        "account",
        "PATCH",
        "/",
        { name: "Acceptance", bio: "Where the battery runs" },
      ],
      ["tenant", "PUT", "/reach/base", { base: "read" }],
    ]);
    expect(w.subrequests()).toBeLessThanOrEqual(
      bound("PATCH", "/api/v3/orgs/:org"),
    );
    // null clears a description, as GitHub's does.
    const cleared = await asPerson("PATCH", ORG, { description: null });
    expect(domainCalls(cleared.w)[0]).toEqual([
      "account",
      "PATCH",
      "/",
      { bio: "" },
    ]);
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

  it("lets a site administrator name an owner where none can act, and gives anyone else the Tenant's own refusal", async () => {
    const outside = (hasOwner: boolean): FakeWorld =>
      fakeWorld({
        tenant: (s) =>
          s.path.startsWith("/reach/members/")
            ? {
                status: 404,
                body: { type: "not-found", message: "Not Found" },
              }
            : hasOwner && s.path.startsWith("/reach/owners/")
              ? {
                  status: 409,
                  body: { type: "has-owner", message: "An owner can act" },
                }
              : undefined,
      });
    const put = async (
      w: FakeWorld,
      who: "admin" | "person" | "agent",
      role: string,
    ) =>
      await call(w, "PUT", ORG + "/memberships/mona", {
        auth: "Bearer " + w.accounts[who].token,
        body: { role },
      });
    const asked = (w: FakeWorld) =>
      domainCalls(w).filter(([, , path]) => path === "/reach/owners/101");

    const stranded = outside(false);
    const named = await put(stranded, "admin", "admin");
    expect([named.status, named.body]).toMatchObject([
      200,
      { state: "active", role: "admin", user: { login: "mona" } },
    ]);
    expect(stranded.subrequests()).toBeLessThanOrEqual(
      bound("PUT", "/api/v3/orgs/:org/memberships/:username"),
    );
    // A member isn't an owner: nothing to name.
    const asMember = outside(false);
    expect((await put(asMember, "admin", "member")).status).toBe(404);
    expect(asked(asMember)).toEqual([]);
    // Where an owner can act, an administrator is told what any outsider is.
    expect((await put(outside(true), "admin", "admin")).status).toBe(404);
    for (const who of ["person", "agent"] as const) {
      const w = outside(false);
      expect((await put(w, who, "admin")).status).toBe(404);
      expect(asked(w)).toEqual([]);
    }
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

  it("renames a team, its slug from the new name; a taken name or a setting githost doesn't keep is 422", async () => {
    const r = await asPerson("PATCH", ORG + "/teams/core", {
      name: "Docs & Guides",
      privacy: "closed",
      parent_team_id: null,
    });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      id: 7,
      slug: "docs-guides",
      name: "Docs & Guides",
      members_count: 1,
    });
    expect(domainCalls(r.w).at(-1)).toEqual([
      "tenant",
      "PUT",
      "/reach/teams/7",
      { slug: "docs-guides", name: "Docs & Guides" },
    ]);
    const same = await asPerson("PATCH", ORG + "/teams/core", {});
    expect([same.status, same.body]).toMatchObject([
      200,
      { slug: "core", name: "Core" },
    ]);
    const taken = await asPerson("PATCH", ORG + "/teams/core", {
      name: "Scout",
    });
    expect([taken.status, taken.body]).toMatchObject([
      422,
      { message: "One of the organization's agents has that name" },
    ]);
    const kept = await asPerson("PATCH", ORG + "/teams/core", {
      name: "Docs",
      description: "Writes things down",
    });
    expect(kept.status).toBe(422);
    expect(JSON.stringify(kept.body)).toContain("description isn't kept");
    expect(domainCalls(kept.w)).toEqual([]);
    expect(
      (await asPerson("PATCH", ORG + "/teams/nope", { name: "x" })).status,
    ).toBe(404);
  });

  it("makes a team maintainer, and a repeat PUT sets the role, member by default as GitHub's", async () => {
    const at = ORG + "/teams/core/memberships/mona";
    const r = await asPerson("PUT", at, { role: "maintainer" });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ role: "maintainer", state: "active" });
    expect(domainCalls(r.w).at(-1)).toEqual([
      "tenant",
      "PUT",
      "/reach/teams/7/members/101",
      { role: "maintainer" },
    ]);
    // No role is GitHub's member: a maintainer PUT again without one is a member after.
    for (const body of [{ role: "member" }, undefined]) {
      const member = await asPerson("PUT", at, body);
      expect(member.body).toMatchObject({ role: "member" });
      expect(domainCalls(member.w).at(-1)?.[3]).toEqual({ role: "member" });
    }
    for (const role of ["admin", "owner", 1]) {
      const bad = await asPerson("PUT", at, { role });
      expect(bad.status).toBe(422);
      expect(JSON.stringify(bad.body)).toContain(
        "role must be member or maintainer",
      );
      expect(domainCalls(bad.w)).toEqual([]);
    }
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
      { role: "member" },
    ]);
    const outsider = await asPerson("PUT", at + "hubot");
    expect(outsider.status).toBe(422);
    expect(JSON.stringify(outsider.body)).toContain(
      "PUT /orgs/acceptance/memberships/hubot",
    );
    // An org agent is a member, so its refusal as a maintainer is said in its own words.
    const agent = await asPerson("PUT", at + "mona%2Fscout", {
      role: "maintainer",
    });
    expect(agent.status).toBe(422);
    expect(JSON.stringify(agent.body)).toContain(
      "An agent can't be a team's maintainer",
    );
    expect(JSON.stringify(agent.body)).not.toContain("is not a member");
    expect(
      (await asPerson("PUT", at + "mona%2Fscout", { role: "member" })).status,
    ).toBe(200);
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

  it("deletes a team by slug, at the Tenant, which holds it to an owner; no such team is 404", async () => {
    const gone = await asPerson("DELETE", ORG + "/teams/core");
    expect(gone.status).toBe(204);
    expect(gone.body).toBeNull();
    expect(domainCalls(gone.w).at(-1)).toEqual([
      "tenant",
      "DELETE",
      "/reach/teams/7",
      null,
    ]);
    const nope = await asPerson("DELETE", ORG + "/teams/nope");
    expect(nope.status).toBe(404);
    expect(domainCalls(nope.w).map(([, method]) => method)).not.toContain(
      "DELETE",
    );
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
      ci_minutes: { used: 12, included: 3000, refused_at: null },
      storage: { used_bytes: 1024, included_bytes: null },
      agents: { count: 1, included: 10 },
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

describe("invitations and the caller's memberships at GitHub's paths", () => {
  // Wire id 4194316: the acceptance Tenant (1) times 2^22, plus its invitation 12; 4194317 its 13.
  it("lists an org's invitations in GitHub's shape and withdraws one by its wire id", async () => {
    const r = await asPerson("GET", ORG + "/invitations");
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject([
      {
        id: 4194317,
        email: null,
        role: "admin",
        inviter: { login: "mona" },
        expires_at: "2023-11-21T22:13:20Z",
      },
    ]);
    expect(domainCalls(r.w)).toEqual([
      ["tenant", "GET", "/reach/invitations?kind=org", null],
    ]);
    const del = await asPerson("DELETE", ORG + "/invitations/4194317");
    expect(del.status).toBe(204);
    expect(domainCalls(del.w)).toEqual([
      ["tenant", "DELETE", "/reach/invitations/13", null],
    ]);
    // Another Tenant's invitation isn't this org's.
    const other = await asPerson("DELETE", ORG + "/invitations/8388621");
    expect(other.status).toBe(404);
    expect(domainCalls(other.w)).toEqual([]);
  });

  it("lists a repository's invitations at its owner's Tenant and withdraws one", async () => {
    const r = await asPerson("GET", "/api/v3/repos/acceptance/pin/invitations");
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject([
      {
        id: 4194316,
        repository: { full_name: "acceptance/pin" },
        invitee: { id: 102 },
        permissions: "read",
      },
    ]);
    expect(domainCalls(r.w)).toEqual([
      ["tenant", "GET", "/reach/invitations?kind=repo&repoId=501", null],
    ]);
    const del = await asPerson(
      "DELETE",
      "/api/v3/repos/acceptance/pin/invitations/4194316",
    );
    expect(del.status).toBe(204);
    expect(domainCalls(del.w)).toEqual([
      ["tenant", "DELETE", "/reach/invitations/12", null],
    ]);
  });

  it("answers a repository's invitations 404 to whoever doesn't administer it, an invitee too", async () => {
    // The Tenant says the caller doesn't administer pin, though it lists the caller's own: the
    // repository's list is its admins' (docs/api/v3.md, members:admin), so it isn't there, as a name
    // that isn't. The caller's own is at /user/repository_invitations.
    const w = fakeWorld({
      tenant: (s) =>
        s.method === "GET" && s.path.startsWith("/reach/invitations?")
          ? {
              status: 200,
              body: {
                invitations: [
                  {
                    inviteId: 12,
                    kind: "repo",
                    repoId: 501,
                    inviteeId: 102,
                    role: "read",
                    refs: null,
                    paths: null,
                    invitedBy: 101,
                    createdAt: 1_700_000_000_000,
                    expiresAt: 1_700_000_000_000 + 7 * 86_400_000,
                    answerable: true,
                  },
                ],
                more: false,
                omitted: false,
                administers: false,
              } satisfies Reach.InvitationsAnswer,
            }
          : undefined,
    });
    const r = await call(w, "GET", "/api/v3/repos/acceptance/pin/invitations", {
      auth: "Bearer " + w.accounts.person.token,
    });
    expect(r.status).toBe(404);
    expect(w.subrequests()).toBeLessThanOrEqual(
      bound("GET", "/api/v3/repos/:owner/:repo/invitations"),
    );
  });

  it("lists the caller's pending invitations, then their memberships, and no org they only collaborate in", async () => {
    const r = await asPerson("GET", "/api/v3/user/memberships/orgs");
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject([
      {
        state: "pending",
        role: "admin",
        organization: { login: "acceptance" },
        user: { id: 102 },
        inviter: { login: "mona" },
      },
      {
        state: "active",
        role: "member",
        organization: { login: "acceptance" },
      },
    ]);
    // octo-org's repository is all they have there: not a membership.
    expect(Array.isArray(r.body) ? r.body.length : -1).toBe(2);
    expect(JSON.stringify(r.body)).not.toContain("octo-org");
    const pending = await asPerson(
      "GET",
      "/api/v3/user/memberships/orgs?state=pending",
    );
    expect(Array.isArray(pending.body) ? pending.body.length : -1).toBe(1);
    expect(
      (await asPerson("GET", "/api/v3/user/memberships/orgs?state=gone"))
        .status,
    ).toBe(422);
  });

  it("answers one membership: active for a member", async () => {
    const r = await asPerson("GET", "/api/v3/user/memberships/orgs/acceptance");
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      state: "active",
      role: "member",
      user: { id: 102 },
    });
  });

  it("accepts with PATCH state active, and declines with DELETE, at the org's Tenant", async () => {
    const path = "/api/v3/user/memberships/orgs/acceptance";
    const accept = await asPerson("PATCH", path, { state: "active" });
    expect(accept.status).toBe(200);
    expect(accept.body).toMatchObject({ state: "active", role: "admin" });
    expect(domainCalls(accept.w).at(-1)).toEqual([
      "tenant",
      "POST",
      "/reach/invitations/13/accept",
      null,
    ]);
    expect((await asPerson("PATCH", path, { state: "pending" })).status).toBe(
      422,
    );
    const decline = await asPerson("DELETE", path);
    expect(decline.status).toBe(204);
    expect(domainCalls(decline.w).at(-1)).toEqual([
      "tenant",
      "DELETE",
      "/reach/invitations/13",
      null,
    ]);
  });

  it("answers an agent's repository invitation at the inviting Tenant, for a live agent only", async () => {
    const r = await asPerson(
      "DELETE",
      "/api/v3/users/mona%2Fscout/repository_invitations/4194316",
    );
    expect(r.status).toBe(204);
    expect(domainCalls(r.w)).toEqual([
      ["tenant", "DELETE", "/reach/invitations/12", null],
    ]);
    const accept = await asPerson(
      "PATCH",
      "/api/v3/users/mona/scout/repository_invitations/4194316",
    );
    expect(accept.status).toBe(204);
    expect(
      (
        await asPerson(
          "PATCH",
          "/api/v3/users/mona/nobody/repository_invitations/4194316",
        )
      ).status,
    ).toBe(404);
  });
});

describe("an agent's received repository invitations", () => {
  it("are read at its home, its owner's Tenant, for the agent asked", async () => {
    const r = await asPerson(
      "GET",
      "/api/v3/users/mona%2Fscout/repository_invitations",
    );
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject([
      { id: 4194316, repository: { full_name: "acceptance/pin" } },
    ]);
    expect(r.w.sent.find((s) => s.to === "tenant")).toMatchObject({
      name: "t101",
      method: "GET",
      path: "/views/invitations?accountId=" + String(2 ** 40 + 1025),
    });
    expect(
      (
        await asPerson(
          "GET",
          "/api/v3/users/mona/nobody/repository_invitations",
        )
      ).status,
    ).toBe(404);
  });
});

describe("an organization's agents", () => {
  it("lists them at the org's Account on the caller's seal, with its Tenant's stats", async () => {
    const r = await asPerson("GET", "/api/v3/orgs/octo-org/agents");
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject([
      { type: "Bot", agent_owner: { login: "octo-org", type: "Organization" } },
    ]);
    expect(
      r.w.sent
        .filter((s) => s.to === "account" || s.to === "tenant")
        .map((s) => [s.name, s.method, s.path.split("?")[0]]),
    ).toEqual([
      ["a3", "GET", "/agents"],
      ["t3", "GET", "/feed/agents"],
    ]);
    expect(
      (await asPerson("GET", "/api/v3/orgs/acceptance/agents")).status,
    ).toBe(404);
    expect(
      (await call(fakeWorld(), "GET", "/api/v3/orgs/octo-org/agents")).status,
    ).toBe(401);
  });
});
