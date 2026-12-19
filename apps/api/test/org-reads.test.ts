// One member and one team of an organization (rest orgs.ts): each read is the org's members' only,
// as the gateway's v3-orgs.ts needMember had it. Anonymous 401, a signed-in non-member 404 (as
// for no such org), a member the answer; and no route makes more calls than routes.ts says. The
// fake acceptance org (fakes.ts fakeOrgReach) has mona (admin) as its one member, an owner, on
// its team core as its maintainer; hubot (person) is outside it.
import { describe, expect, it } from "vitest";
import { API_ROUTES } from "../src/routes.ts";
import { fakeWorld, type FakeWorld } from "./fakes.ts";
import { call } from "./http.ts";

const O = "/api/v3/orgs/acceptance";

/** Each read: its route, a path a member gets an answer from, and that answer's status. */
const READS = [
  ["/api/v3/orgs/:org/members/:username", O + "/members/mona", 204],
  ["/api/v3/orgs/:org/memberships/:username", O + "/memberships/mona", 200],
  ["/api/v3/orgs/:org/teams/:team_slug", O + "/teams/core", 200],
  [
    "/api/v3/orgs/:org/teams/:team_slug/members",
    O + "/teams/core/members",
    200,
  ],
  [
    "/api/v3/orgs/:org/teams/:team_slug/memberships/:username",
    O + "/teams/core/memberships/mona",
    200,
  ],
] as const;

function boundOf(path: string): number {
  const r = API_ROUTES.find((x) => x.method === "GET" && x.path === path);
  if (r === undefined) throw new Error("no route " + path);
  return r.subrequests;
}

/** The calls past the caller's own: the directory's and the Tenant's. */
const routeCalls = (w: FakeWorld): number =>
  w.sent.filter((s) => s.to === "directory" || s.to === "tenant").length;

describe("an organization's member and team reads", () => {
  for (const [route, path, status] of READS) {
    it(
      route + ": anonymous 401, a non-member 404, a member " + String(status),
      async () => {
        const anon = fakeWorld({ orgReads: true });
        const a = await call(anon, "GET", path);
        expect(a.status).toBe(401);
        expect(a.body).toMatchObject({ message: "Requires authentication" });
        expect(routeCalls(anon)).toBe(0);

        const outside = fakeWorld({ orgReads: true });
        const o = await call(outside, "GET", path, {
          auth: "Bearer " + outside.accounts.person.token,
        });
        expect(o.status).toBe(404);
        expect(outside.subrequests()).toBeLessThanOrEqual(boundOf(route));

        const inside = fakeWorld({ orgReads: true });
        const m = await call(inside, "GET", path, {
          auth: "Bearer " + inside.accounts.admin.token,
        });
        expect(m.status).toBe(status);
        expect(inside.subrequests()).toBeLessThanOrEqual(boundOf(route));
        // The route's own calls are exactly its rest function's bound: none grows with the data.
        expect(routeCalls(inside)).toBe(boundOf(route) - 3);
      },
    );
  }

  it("shows a signed-in outsider the org's public members (none), as it does anyone", async () => {
    const w = fakeWorld({ orgReads: true });
    const auth = "Bearer " + w.accounts.person.token;
    // The Tenant tells only those inside who's a member: its 404 means this caller isn't one.
    const members = await call(w, "GET", O + "/members", { auth });
    expect([members.status, members.body]).toEqual([200, []]);
  });

  it("answers the org's teams and the caller's own orgs only to someone signed in", async () => {
    for (const path of [O + "/teams", "/api/v3/user/orgs"]) {
      const w = fakeWorld({ orgReads: true });
      const a = await call(w, "GET", path);
      expect(a.status, path).toBe(401);
      expect(routeCalls(w)).toBe(0);
    }
  });

  it("answers GitHub's shapes", async () => {
    const w = fakeWorld({ orgReads: true });
    const auth = "Bearer " + w.accounts.admin.token;
    expect(
      (await call(w, "GET", O + "/memberships/mona", { auth })).body,
    ).toMatchObject({
      state: "active",
      role: "admin",
      organization: { login: "acceptance", type: "Organization" },
      user: { login: "mona", id: 101 },
    });
    expect(
      (await call(w, "GET", O + "/teams/core", { auth })).body,
    ).toMatchObject({
      slug: "core",
      name: "Core",
      members_count: 1,
    });
    expect(
      (await call(w, "GET", O + "/teams/core/members", { auth })).body,
    ).toEqual([expect.objectContaining({ login: "mona", id: 101 })]);
    // Their role on the team, as the Tenant holds it: mona maintains core.
    expect(
      (await call(w, "GET", O + "/teams/core/memberships/mona", { auth })).body,
    ).toMatchObject({ role: "maintainer", state: "active" });
    // An agent by its owner/name, as PUT takes it.
    expect(
      (
        await call(w, "GET", O + "/teams/core/memberships/mona%2Fscout", {
          auth,
        })
      ).body,
    ).toMatchObject({ role: "member", state: "active" });
  });

  it("filters a team's members by their role on it, at the Tenant, and refuses another role 422", async () => {
    const asked = async (role: string) => {
      const w = fakeWorld({ orgReads: true });
      const r = await call(w, "GET", O + "/teams/core/members" + role, {
        auth: "Bearer " + w.accounts.admin.token,
      });
      const read = w.sent.find(
        (s) => s.to === "tenant" && s.path.startsWith("/reach/teams/3/members"),
      );
      return { status: r.status, body: r.body, path: read?.path };
    };
    const maintainers = await asked("?role=maintainer");
    expect(maintainers.body).toEqual([
      expect.objectContaining({ login: "mona", id: 101 }),
    ]);
    expect(maintainers.path).toContain("role=maintainer");
    const members = await asked("?role=member");
    expect([members.status, members.body]).toEqual([200, []]);
    expect(members.path).toContain("role=member");
    // all, as no role at all: the Tenant is asked for everyone.
    for (const role of ["?role=all", ""]) {
      const all = await asked(role);
      expect(all.body).toHaveLength(1);
      expect(all.path).not.toContain("role=");
    }
    const bad = await asked("?role=owner");
    expect(bad.status).toBe(422);
    expect(bad.path).toBeUndefined();
  });

  it("404s a member asking about someone outside, an unknown team, and a person's account", async () => {
    const w = fakeWorld({ orgReads: true });
    const auth = "Bearer " + w.accounts.admin.token;
    for (const path of [
      O + "/members/acceptance-agents",
      O + "/members/nobody",
      O + "/memberships/acceptance-agents",
      O + "/teams/ghosts",
      O + "/teams/ghosts/members",
      O + "/teams/Bad_Slug",
      O + "/teams/core/memberships/acceptance-agents",
      O + "/teams/ghosts/memberships/mona",
      "/api/v3/orgs/mona/members/mona",
      "/api/v3/orgs/mona/teams/core",
    ])
      expect((await call(w, "GET", path, { auth })).status, path).toBe(404);
  });

  it("refuses a bad credential 401, and writes 405", async () => {
    const w = fakeWorld({ orgReads: true });
    expect(
      (await call(w, "GET", O + "/members/mona", { auth: "Bearer nope" }))
        .status,
    ).toBe(401);
    expect(
      (
        await call(w, "POST", O + "/teams/core", {
          auth: "Bearer " + w.accounts.admin.token,
        })
      ).status,
    ).toBe(405);
  });
});
