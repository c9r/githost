// REST v3's repository writes, profile, site administrators and collaborators through api: the
// claims each call carries and what only api adds (201, 204, 401 before any Domain). What each
// answers is @githost/rest's, tested there.
import { describe, expect, it } from "vitest";
import { claimAt, fakeWorld } from "./fakes.ts";
import { call } from "./http.ts";
import { HttpError } from "@githost/lib/http-error";
import { planLimitResponse } from "../src/rest/rest-http.ts";

describe("REST v3 repository and account writes", () => {
  it("refuses people named on a create, which it can't add, rather than dropping them", async () => {
    for (const key of ["writers", "readers", "admins", "collaborators"]) {
      const w = fakeWorld();
      const r = await call(w, "POST", "/api/v3/user/repos", {
        auth: "Bearer " + w.accounts.person.token,
        body: { name: "x", [key]: ["mona"] },
      });
      expect(r.status, key).toBe(422);
      expect(JSON.stringify(r.body)).toContain("/collaborators/");
      expect(w.sent.some((c) => c.path === "/repos")).toBe(false);
    }
  });

  it("makes a repository with S(api, create) on the caller's seal, 201 with Location", async () => {
    const w = fakeWorld();
    const r = await call(w, "POST", "/api/v3/user/repos", {
      auth: "Bearer " + w.accounts.person.token,
      body: { name: "field-guide", private: false },
    });
    expect(r.status).toBe(201);
    expect(r.headers.get("location")).toMatch(
      /\/api\/v3\/repos\/acceptance\/pin$/,
    );
    const made = w.sent.find(
      (s) => s.to === "repo-service" && s.path === "/repos",
    );
    if (made === undefined) throw new Error("no create call");
    expect(await claimAt(made, "repo")).toEqual({
      iss: "api",
      purpose: "create",
      acting: "on",
    });
    expect(made.body).toMatchObject({
      name: "field-guide",
      visibility: "public",
    });
  });

  it("makes a repository in an org on the caller's seal; a person's login is 404 without a create", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    const r = await call(w, "POST", "/api/v3/orgs/acceptance/repos", {
      auth,
      body: { name: "field-guide", visibility: "private" },
    });
    expect(r.status).toBe(201);
    const made = w.sent.filter(
      (s) => s.to === "repo-service" && s.path === "/repos",
    );
    expect(made.length).toBe(1);
    expect(made[0]?.body).toMatchObject({
      owner: { id: 1 },
      name: "field-guide",
      visibility: "private",
    });
    // As main: what says nothing is private, and the acceptance org's are always private.
    const plain = await call(w, "POST", "/api/v3/user/repos", {
      auth,
      body: { name: "secrets" },
    });
    expect(plain.status).toBe(201);
    expect(
      w.sent
        .filter((s) => s.to === "repo-service" && s.path === "/repos")
        .at(-1)?.body,
    ).toMatchObject({ name: "secrets", visibility: "private" });
    for (const body of [
      { name: "open", visibility: "public" },
      { name: "open", private: false },
    ]) {
      const open = await call(w, "POST", "/api/v3/orgs/acceptance/repos", {
        auth,
        body,
      });
      expect([open.status, open.body]).toMatchObject([
        422,
        { message: "acceptance repositories are always private" },
      ]);
    }
    const person = await call(w, "POST", "/api/v3/orgs/mona/repos", {
      auth,
      body: { name: "x" },
    });
    expect(person.status).toBe(404);
    expect(
      w.sent.filter((s) => s.to === "repo-service" && s.path === "/repos")
        .length,
    ).toBe(2);
  });

  it("invites a person as a collaborator (201) and grants an agent at once (204)", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    const person = await call(
      w,
      "PUT",
      "/api/v3/repos/acceptance/pin/collaborators/mona",
      {
        auth,
        body: { permission: "pull" },
      },
    );
    expect(person.status).toBe(201);
    expect(person.body).toMatchObject({
      id: 2 ** 22 + 12,
      permissions: "read",
    });
    const agent = await call(
      w,
      "PUT",
      "/api/v3/repos/acceptance/pin/collaborators/mona%2Fscout",
      { auth, body: { permission: "push" } },
    );
    expect(agent.status).toBe(204);
    const twoSegments = await call(
      w,
      "PUT",
      "/api/v3/repos/acceptance/pin/collaborators/mona/scout",
      { auth, body: { permission: "push" } },
    );
    expect(twoSegments.status).toBe(204);
    expect(
      w.sent
        .filter((s) => s.to === "tenant")
        .map((s) => s.method + " " + s.path),
    ).toEqual([
      "PUT /reach/access/501/101",
      "POST /reach/invitations",
      "PUT /reach/access/501/" + String(2 ** 40 + 1025),
      "PUT /reach/access/501/" + String(2 ** 40 + 1025),
    ]);
  });

  it("changes a person's grant at once, a demotion included, and withdraws it with DELETE", async () => {
    const w = fakeWorld({ granted: [101] });
    const auth = "Bearer " + w.accounts.person.token;
    const demoted = await call(
      w,
      "PUT",
      "/api/v3/repos/acceptance/pin/collaborators/mona",
      { auth, body: { permission: "pull" } },
    );
    // The limits in force, which a change of role keeps: neither was sent as null.
    expect([demoted.status, demoted.body]).toEqual([
      200,
      { role_name: "read", ref_patterns: ["refs/heads/bot/**"], paths: null },
    ]);
    const lifted = await call(
      w,
      "PUT",
      "/api/v3/repos/acceptance/pin/collaborators/mona",
      { auth, body: { permission: "pull", refs: null } },
    );
    expect([lifted.status, lifted.body]).toEqual([204, null]);
    const removed = await call(
      w,
      "DELETE",
      "/api/v3/repos/acceptance/pin/collaborators/mona",
      { auth },
    );
    expect([removed.status, removed.body]).toEqual([204, null]);
    const tenant = w.sent.filter((s) => s.to === "tenant");
    expect(tenant.map((s) => s.method + " " + s.path)).toEqual([
      "PUT /reach/access/501/101",
      "PUT /reach/access/501/101",
      "DELETE /reach/access/501/101",
    ]);
    expect(tenant[0]?.body).toEqual({ role: "read" });
    expect(tenant[1]?.body).toEqual({ role: "read", refs: null });
  });

  it("answers the caller as GitHub's authenticated user: a person, an agent with its owner; 401 signed out", async () => {
    const w = fakeWorld();
    const me = await call(w, "GET", "/api/v3/user", {
      auth: "Bearer " + w.accounts.admin.token,
    });
    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({
      login: "mona",
      id: 101,
      type: "User",
      name: "Mona",
      bio: "octo",
      site_admin: true,
    });
    expect(
      w.sent
        .filter((s) => s.to === "account")
        .map((s) => s.method + " " + s.path),
    ).toEqual(["GET /"]);

    const agent = await call(w, "GET", "/api/v3/user", {
      auth: "Bearer " + w.accounts.agent.token,
    });
    expect(agent.status).toBe(200);
    expect(agent.body).toMatchObject({
      login: "mona/scout",
      type: "Bot",
      agent_owner: { login: "mona", type: "User" },
    });

    const before = w.sent.length;
    expect((await call(w, "GET", "/api/v3/user")).status).toBe(401);
    expect(w.sent.slice(before).filter((s) => s.to === "account")).toEqual([]);
  });

  it("answers the caller's plan and usage in main's shape, named by its payer; 401 signed out", async () => {
    const w = fakeWorld();
    const r = await call(w, "GET", "/api/v3/user/plan", {
      auth: "Bearer " + w.accounts.agent.token,
    });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      account: "mona",
      plan: { name: "team", label: "Team", description: null, price: null },
      period: {
        name: "2026-12",
        start: "2026-12-01T00:00:00.000Z",
        end: "2027-01-01T00:00:00.000Z",
      },
      ci_minutes: { used: 12, included: 3000, refused_at: null },
      storage: {
        used_bytes: 1024,
        included_bytes: null,
        refused_at_bytes: null,
      },
      agents: { count: 1, included: 10 },
      warnings: [],
    });
    expect(
      w.sent
        .filter((s) => s.to === "account")
        .map((s) => s.method + " " + s.path),
    ).toEqual(["GET /plan/usage"]);
    expect((await call(w, "GET", "/api/v3/user/plan")).status).toBe(401);
  });

  it("changes the caller's profile and promotes a site administrator; refuses strangers 401", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    // The administrator is the directory's mona (101).
    const me = await call(w, "PATCH", "/api/v3/user", {
      auth,
      body: { name: "Mona", bio: "Lists." },
    });
    expect([me.status, (me.body as { bio: string }).bio]).toEqual([
      200,
      "Lists.",
    ]);
    expect(
      (await call(w, "PUT", "/api/v3/users/mona/site_admin", { auth })).status,
    ).toBe(204);
    expect(
      w.sent.find((s) => s.to === "account" && s.path === "/site-admin")?.body,
    ).toEqual({ siteAdmin: true });
    const before = w.sent.length;
    expect((await call(w, "PATCH", "/api/v3/user", { body: {} })).status).toBe(
      401,
    );
    expect(
      (await call(w, "POST", "/api/v3/user/repos", { body: { name: "x" } }))
        .status,
    ).toBe(401);
    expect(w.sent.slice(before).filter((s) => s.to !== "ratelimit")).toEqual(
      [],
    );
  });

  it("lists kept tips by name and restores one by it, on the caller's seal", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    const list = await call(
      w,
      "GET",
      "/api/v3/repos/acceptance/pin/archived-refs?ref=refs/heads/topic",
      { auth },
    );
    expect(list.status).toBe(200);
    expect(list.body).toMatchObject([
      {
        name: "refs/archive/heads/topic/19700101T000000Z-41",
        reason: "force_push",
      },
    ]);
    const back = await call(
      w,
      "POST",
      "/api/v3/repos/acceptance/pin/archived-refs/restore",
      {
        auth,
        body: { archive: "refs/archive/heads/topic/19700101T000000Z-41" },
      },
    );
    expect([back.status, back.body]).toEqual([
      200,
      { ref: "refs/heads/topic", sha: "c".repeat(40) },
    ]);
    const gone = await call(
      w,
      "DELETE",
      "/api/v3/repos/acceptance/pin/archived-refs?archive=refs/archive/heads/topic/19700101T000000Z-41",
      { auth },
    );
    expect([gone.status, gone.body]).toEqual([202, { removed: 1 }]);
    expect(
      w.sent.filter((s) => s.to === "repo").map((s) => s.method + " " + s.path),
    ).toEqual([
      "GET /refs/kept?ref=refs%2Fheads%2Ftopic&limit=30",
      "POST /refs/kept/41/restore",
      "DELETE /refs/kept/41?name=refs%2Farchive%2Fheads%2Ftopic%2F19700101T000000Z-41",
    ]);
  });
});

describe("a ref deleted as GitHub's git refs API does", () => {
  it("deletes a branch by its heads/ name (gh pr merge --delete-branch), 422 for one that doesn't exist", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    const gone = await call(
      w,
      "DELETE",
      "/api/v3/repos/acceptance/pin/git/refs/heads/topic",
      { auth },
    );
    expect(gone.status).toBe(204);
    const missing = await call(
      w,
      "DELETE",
      "/api/v3/repos/acceptance/pin/git/refs/heads/nope",
      { auth },
    );
    expect([missing.status, missing.body]).toMatchObject([
      422,
      { message: "Reference does not exist" },
    ]);
    expect(
      (
        await call(
          w,
          "DELETE",
          "/api/v3/repos/acceptance/pin/git/refs/heads/topic",
          {},
        )
      ).status,
    ).toBe(401);
    expect(
      w.sent.filter((s) => s.to === "repo").map((s) => s.method + " " + s.path),
    ).toEqual([
      "DELETE /refs?ref=refs%2Fheads%2Ftopic",
      "DELETE /refs?ref=refs%2Fheads%2Fnope",
    ]);
  });
});

describe("an unknown login names no private repository", () => {
  it("answers 422 to a caller who reads the repository, and a stranger the 404 a missing one gets", async () => {
    for (const [hidden, status] of [
      [false, 422],
      [true, 404],
    ] as const) {
      const w = fakeWorld({ hidden });
      const auth = "Bearer " + w.accounts.person.token;
      const collaborator = await call(
        w,
        "PUT",
        "/api/v3/repos/acceptance/pin/collaborators/nobody-here",
        { auth, body: {} },
      );
      const protection = await call(
        w,
        "PUT",
        "/api/v3/repos/acceptance/pin/branches/main/protection",
        {
          auth,
          body: {
            required_status_checks: null,
            enforce_admins: false,
            required_pull_request_reviews: {
              bypass_pull_request_allowances: { users: ["nobody-here"] },
            },
            restrictions: null,
          },
        },
      );
      expect([collaborator.status, protection.status], String(hidden)).toEqual([
        status,
        status,
      ]);
      expect(w.sent.some((s) => s.to === "tenant")).toBe(false);
    }
  });
});

describe("branch protection's dismissal restrictions", () => {
  it("refuses naming who may dismiss reviews 422, rather than dropping it; empty lists are GitHub's none", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    const put = (dismissal: unknown) =>
      call(w, "PUT", "/api/v3/repos/acceptance/pin/branches/main/protection", {
        auth,
        body: {
          required_status_checks: null,
          enforce_admins: false,
          required_pull_request_reviews: {
            dismissal_restrictions: dismissal,
          },
          restrictions: null,
        },
      });
    for (const named of [{ users: ["mona"] }, { teams: ["core"] }]) {
      const r = await put(named);
      expect([r.status, r.body]).toMatchObject([
        422,
        { message: "dismissal_restrictions aren't supported" },
      ]);
    }
    expect((await put({ users: [], teams: [] })).status).not.toBe(422);
  });
});

describe("REST v3 received invitations", () => {
  it("lists the caller's invitations, and accepts and declines one at its Tenant", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    const list = await call(w, "GET", "/api/v3/user/repository_invitations", {
      auth,
    });
    expect(list.status).toBe(200);
    expect(list.body).toMatchObject([
      {
        id: 2 ** 22 + 12,
        permissions: "read",
        repository: { full_name: "acceptance/pin" },
      },
    ]);
    const path = "/api/v3/user/repository_invitations/" + String(2 ** 22 + 12);
    expect((await call(w, "PATCH", path, { auth })).status).toBe(204);
    expect((await call(w, "DELETE", path, { auth })).status).toBe(204);
    expect(
      w.sent
        .filter((s) => s.to === "tenant")
        .map((s) => s.method + " " + s.path),
    ).toEqual([
      "GET /views/invitations",
      "POST /reach/invitations/12/accept",
      "DELETE /reach/invitations/12",
    ]);
  });

  it("answers 404 for a number that's no invitation and 401 signed out, asking no Tenant", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    for (const id of ["12", "nope", "0"])
      expect(
        (
          await call(w, "PATCH", "/api/v3/user/repository_invitations/" + id, {
            auth,
          })
        ).status,
      ).toBe(404);
    expect(
      (
        await call(
          w,
          "PATCH",
          "/api/v3/user/repository_invitations/" + String(2 ** 22 + 12),
          {},
        )
      ).status,
    ).toBe(401);
    expect(w.sent.filter((s) => s.to === "tenant")).toEqual([]);
  });
});

describe("REST v3 repository activity", () => {
  it("answers the ref log as GitHub's activities, with Link's next and per_page held to 100", async () => {
    const w = fakeWorld();
    const r = await call(
      w,
      "GET",
      "/api/v3/repos/acceptance/pin/activity?direction=asc&per_page=500",
      { auth: "Bearer " + w.accounts.person.token },
    );
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject([
      {
        id: 6,
        ref: "refs/heads/main",
        activity_type: "branch_creation",
        actor: { login: "mona" },
      },
    ]);
    expect(r.headers.get("link")).toMatch(/rel="next"/);
    const log = w.sent.find(
      (s) => s.to === "repo" && s.path.startsWith("/log"),
    );
    expect(log?.path).toBe("/log?after=0&limit=100");
  });
});

describe("a plan's refusal", () => {
  it("says the sentence, where to raise the plan, and the numbers in the API's names", async () => {
    const page = "https://githost.test/settings/billing";
    const limit = {
      code: "storage_limit",
      account: "mona",
      plan: "free",
      used: 900,
      included: 1000,
      refusedAt: 1100,
      page,
    } as const;
    const r = planLimitResponse(
      new HttpError({
        status: 403,
        type: "over-limit",
        message: "no room",
        planLimit: limit,
      }),
      limit,
      "https://githost.test",
    );
    expect(r.status).toBe(403);
    expect(await r.json()).toEqual({
      message: "no room",
      type: "over-limit",
      code: "storage_limit",
      hint: page,
      plan_limit: {
        code: "storage_limit",
        account: "mona",
        plan: "free",
        used: 900,
        included: 1000,
        refused_at: 1100,
      },
      documentation_url: "https://githost.test/docs/api/billing",
    });
  });
});
