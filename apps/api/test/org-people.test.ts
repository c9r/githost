// An org's people and teams at main's paths (rest/org-people-ops.ts), as scripts/backup.ts's
// accounts half reads and restores them (program tests/parity/backup.ts B-26..B-30). The fake
// world's org is `acceptance` (1): hubot (102) is its member, mona (101) the site administrator
// outside it, and its one team is `core` (7), with mona on it.
import { describe, expect, it } from "vitest";
import { API_ROUTES } from "../src/routes.ts";
import { claimAt, fakeWorld, type FakeWorld } from "./fakes.ts";
import { call } from "./http.ts";

const ORG = "/api/orgs/acceptance";

/** The route's declared bound. */
function bound(method: string, path: string): number {
  const r = API_ROUTES.find((x) => x.method === method && x.path === path);
  if (r === undefined) throw new Error("no route " + method + " " + path);
  return r.subrequests;
}

const tenantCalls = (w: FakeWorld): string[] =>
  w.sent.filter((s) => s.to === "tenant").map((s) => s.method + " " + s.path);

describe("an org's people and teams at main's paths", () => {
  it("lists members, teams and a team's members to a site administrator outside the org, on S(api, admin), within each bound", async () => {
    const reads = [
      [
        ORG + "/members?limit=500",
        "/api/orgs/:org/members",
        [{ login: "mona", role: "owner" }],
      ],
      [
        ORG + "/teams",
        "/api/orgs/:org/teams",
        [{ slug: "core", name: "Core", members: 1 }],
      ],
      [
        ORG + "/teams/core/members",
        "/api/orgs/:org/teams/:slug/members",
        [{ login: "mona", role: "member" }],
      ],
    ] as const;
    for (const [path, route, body] of reads) {
      const w = fakeWorld();
      const r = await call(w, "GET", path, {
        auth: "Bearer " + w.accounts.admin.token,
      });
      expect([path, r.status, r.body]).toEqual([path, 200, body]);
      expect(w.subrequests()).toBeLessThanOrEqual(bound("GET", route));
      // Her own seal is refused (404 outside); auth says she's an administrator; the read goes on
      // api's admin claim.
      expect(w.sent.some((s) => s.path === "/service/site-admin")).toBe(true);
      const last = w.sent.filter((s) => s.to === "tenant").at(-1);
      if (last === undefined) throw new Error("no Tenant call");
      expect(await claimAt(last, "repo")).toEqual({
        iss: "api",
        purpose: "admin",
        acting: "for",
      });
    }
  });

  it("lists them to a member on their own seal, without asking auth", async () => {
    const w = fakeWorld();
    const r = await call(w, "GET", ORG + "/teams", {
      auth: "Bearer " + w.accounts.person.token,
    });
    expect(r.status).toBe(200);
    expect(w.sent.some((s) => s.path === "/service/site-admin")).toBe(false);
    expect(tenantCalls(w)).toEqual([
      "POST /reach/members/which",
      "GET /reach/teams?after=0&limit=100",
    ]);
  });

  it("answers 404 to anyone outside who isn't an administrator, and for no such organization or team", async () => {
    const w = fakeWorld();
    expect((await call(w, "GET", ORG + "/members")).status).toBe(404);
    expect(
      (
        await call(w, "GET", ORG + "/teams", {
          auth: "Bearer " + w.accounts.agent.token,
        })
      ).status,
    ).toBe(404);
    const admin = "Bearer " + w.accounts.admin.token;
    expect(
      (await call(w, "GET", "/api/orgs/mona/members", { auth: admin })).status,
    ).toBe(404);
    expect(
      (await call(w, "GET", ORG + "/teams/nope/members", { auth: admin }))
        .status,
    ).toBe(404);
  });

  it("makes a team and adds its member for an administrator (B-29, B-30), refusing a member 403", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    const made = await call(w, "POST", ORG + "/teams", {
      auth,
      body: { name: "Core Team" },
    });
    expect([made.status, made.body]).toEqual([
      201,
      { slug: "core-team", name: "Core Team" },
    ]);
    expect(w.subrequests()).toBeLessThanOrEqual(
      bound("POST", "/api/orgs/:org/teams"),
    );
    const before = w.subrequests();
    const added = await call(w, "PUT", ORG + "/teams/core/members/Mona", {
      auth,
    });
    expect([added.status, added.body]).toEqual([
      200,
      { slug: "core", login: "mona", role: "member" },
    ]);
    expect(w.subrequests() - before).toBeLessThanOrEqual(
      bound("PUT", "/api/orgs/:org/teams/:slug/members/:login"),
    );
    // A backup's restore gives a maintainer back as one; another role is 400, before the Tenant's write.
    const kept = await call(w, "PUT", ORG + "/teams/core/members/Mona", {
      auth,
      body: { role: "maintainer" },
    });
    expect([kept.status, kept.body]).toEqual([
      200,
      { slug: "core", login: "mona", role: "maintainer" },
    ]);
    expect(
      w.sent.filter((s) => s.to === "tenant" && s.method === "PUT").at(-1)
        ?.body,
    ).toEqual({ role: "maintainer" });
    expect(
      (
        await call(w, "PUT", ORG + "/teams/core/members/Mona", {
          auth,
          body: { role: "owner" },
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await call(w, "PUT", ORG + "/teams/core/members/acceptance-agents", {
          auth,
        })
      ).status,
    ).toBe(422);
    expect(
      (await call(w, "PUT", ORG + "/teams/nope/members/mona", { auth })).status,
    ).toBe(404);
    for (const body of [{}, { name: "" }, { name: "x", slug: "Not A Slug" }])
      expect(
        (await call(w, "POST", ORG + "/teams", { auth, body })).status,
      ).toBe(400);
    const member = "Bearer " + w.accounts.person.token;
    expect(
      (
        await call(w, "POST", ORG + "/teams", {
          auth: member,
          body: { name: "x" },
        })
      ).status,
    ).toBe(403);
    expect(
      (await call(w, "PUT", ORG + "/teams/core/members/mona", { auth: member }))
        .status,
    ).toBe(403);
  });
});

describe("an administrator's restored member (PUT /api/admin/orgs/:org/members/:login, B-26)", () => {
  const PATH = "/api/admin/orgs/acceptance/members/Acceptance-Agents";

  it("adds the member with their role, with no invitation, on the Tenant's restore route", async () => {
    const w = fakeWorld();
    const r = await call(w, "PUT", PATH, {
      auth: "Bearer " + w.accounts.admin.token,
      body: { role: "owner" },
    });
    expect([r.status, r.body]).toEqual([
      200,
      { login: "acceptance-agents", role: "owner", restore: true },
    ]);
    expect(tenantCalls(w)).toEqual(["PUT /reach/members/2/restore"]);
    const put = w.sent.at(-1);
    if (put === undefined) throw new Error("no call");
    expect(put.name).toBe("t1");
    expect(await claimAt(put, "repo")).toEqual({
      iss: "api",
      purpose: "admin",
      acting: "for",
    });
    expect(w.subrequests()).toBeLessThanOrEqual(
      bound("PUT", "/api/admin/orgs/:org/members/:login"),
    );
  });

  it("refuses a role (400), no such org or person (404), and everyone but an administrator", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    expect(
      (await call(w, "PUT", PATH, { auth, body: { role: "admin" } })).status,
    ).toBe(400);
    for (const path of [
      "/api/admin/orgs/mona/members/acceptance-agents",
      "/api/admin/orgs/acceptance/members/nobody",
      "/api/admin/orgs/acceptance/members/acceptance",
    ])
      expect(
        (await call(w, "PUT", path, { auth, body: { role: "member" } })).status,
      ).toBe(404);
    expect(
      (await call(w, "PUT", PATH, { body: { role: "member" } })).status,
    ).toBe(401);
    for (const who of ["person", "agent"] as const)
      expect(
        (
          await call(w, "PUT", PATH, {
            auth: "Bearer " + w.accounts[who].token,
            body: { role: "member" },
          })
        ).status,
      ).toBe(403);
    expect(tenantCalls(w)).toEqual([]);
  });
});

describe("a team's grant on an org's repository (B-13)", () => {
  const GRANT = "/api/repos/acceptance%2Fpin/teams/core";

  it("grants it for a site administrator outside the org, on S(api, admin), within its bound", async () => {
    const w = fakeWorld();
    const r = await call(w, "PUT", GRANT, {
      auth: "Bearer " + w.accounts.admin.token,
      body: { role: "push" },
    });
    expect([r.status, r.body]).toEqual([200, { slug: "core", role: "write" }]);
    expect(w.subrequests()).toBeLessThanOrEqual(
      bound("PUT", "/api/repos/:repo/teams/:slug"),
    );
    const put = w.sent.find(
      (s) => s.method === "PUT" && s.path === "/reach/teams/7/grants/501",
    );
    if (put === undefined) throw new Error("no grant");
    expect(put.body).toEqual({ role: "write", refs: null, paths: null });
    expect(await claimAt(put, "repo")).toEqual({
      iss: "api",
      purpose: "admin",
      acting: "for",
    });
  });

  it("refuses a member 403, anyone outside 404, a team or repository that isn't one 404, a role 400", async () => {
    const w = fakeWorld();
    const admin = "Bearer " + w.accounts.admin.token;
    const put = async (path: string, auth: string, role: unknown) =>
      (await call(w, "PUT", path, { auth, body: { role } })).status;
    expect(await put(GRANT, "Bearer " + w.accounts.person.token, "read")).toBe(
      403,
    );
    expect(await put(GRANT, "Bearer " + w.accounts.agent.token, "read")).toBe(
      404,
    );
    expect(
      await put("/api/repos/acceptance%2Fpin/teams/none", admin, "read"),
    ).toBe(404);
    expect(
      await put("/api/repos/acceptance%2Fnone/teams/core", admin, "read"),
    ).toBe(404);
    expect(await put(GRANT, admin, "owner")).toBe(400);
    const limited = await call(w, "PUT", GRANT, {
      auth: admin,
      body: { role: "write", refs: ["main"] },
    });
    expect(limited.status).toBe(422);
    expect(
      w.sent.some((s) => s.method === "PUT" && s.path.includes("/grants/")),
    ).toBe(false);
    expect((await call(w, "GET", GRANT, { auth: admin })).status).toBe(405);
  });
});

describe("an org's audit log (GET /api/v3/orgs/:org/audit-log)", () => {
  const LOG = "/api/v3/orgs/acceptance/audit-log";

  it("gives a site administrator the entries in GitHub's keys, filtered and Link-paged by `before`, within its bound", async () => {
    const w = fakeWorld();
    const r = await call(w, "GET", LOG + "?why=repository-made&per_page=1", {
      auth: "Bearer " + w.accounts.admin.token,
    });
    expect(r.status).toBe(200);
    expect(r.body).toEqual([
      expect.objectContaining({
        "@timestamp": 1_700_000_000_000,
        _document_id: "9",
        action: "role",
        why: "repository-made",
        actor: "mona",
        actor_id: 101,
        org: "acceptance",
        repo: "acceptance/pin",
        repo_id: 501,
        user: "mona",
        origin: "r501",
      }),
    ]);
    expect(r.headers.get("link")).toContain("before=9");
    expect(w.subrequests()).toBeLessThanOrEqual(
      bound("GET", "/api/v3/orgs/:org/audit-log"),
    );
    expect(tenantCalls(w).at(-1)).toBe(
      "GET /audit?limit=1&why=repository-made",
    );
    const last = w.sent.filter((s) => s.to === "tenant").at(-1);
    if (last === undefined) throw new Error("no Tenant call");
    expect(await claimAt(last, "repo")).toEqual({
      iss: "api",
      purpose: "admin",
      acting: "for",
    });
  });

  it("refuses a member and anyone outside 403 in GitHub's words, signed out 401, an org that isn't there 404, and a filter that isn't a word 400", async () => {
    const w = fakeWorld();
    for (const who of [w.accounts.person, w.accounts.agent]) {
      const r = await call(w, "GET", LOG, { auth: "Bearer " + who.token });
      expect(r.status).toBe(403);
      expect(r.body).toEqual(
        expect.objectContaining({
          message: "Must have admin rights to Repository.",
        }),
      );
    }
    expect((await call(w, "GET", LOG)).status).toBe(401);
    expect(
      (
        await call(w, "GET", "/api/v3/orgs/no-such-org/audit-log", {
          auth: "Bearer " + w.accounts.agent.token,
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await call(w, "GET", LOG + "?what=Role%20x", {
          auth: "Bearer " + w.accounts.admin.token,
        })
      ).status,
    ).toBe(400);
    expect(tenantCalls(w).some((p) => p.startsWith("GET /audit"))).toBe(false);
  });
});
