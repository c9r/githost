// Making people, organizations and agents over REST: each call on the caller's seal, and auth
// deciding who may. What auth decides is tested in auth; here, what api sends and answers.
import { describe, expect, it } from "vitest";
import { MADE_ACCOUNT_ID, claimAt, fakeWorld } from "./fakes.ts";
import { call } from "./http.ts";

describe("POST /api/v3/admin/users and /admin/organizations", () => {
  it("asks auth for the account with S(api, create) on the caller's seal", async () => {
    const w = fakeWorld();
    const r = await call(w, "POST", "/api/v3/admin/users", {
      auth: "Bearer " + w.accounts.admin.token,
      body: { login: "octo", name: "Octo" },
    });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({
      id: MADE_ACCOUNT_ID,
      login: "octo",
      type: "User",
    });
    const made = w.sent.find((s) => s.path === "/service/accounts");
    expect(made?.body).toEqual({ login: "octo", type: "User", name: "Octo" });
    if (made === undefined) throw new Error("no create call");
    expect(await claimAt(made, "auth")).toEqual({
      iss: "api",
      purpose: "create",
      acting: "on",
    });
  });

  it("makes an organization, and refuses naming a first owner other than the caller", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    const r = await call(w, "POST", "/api/v3/admin/organizations", {
      auth,
      body: { login: "acme", profile_name: "Acme" },
    });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ login: "acme", type: "Organization" });
    const other = await call(w, "POST", "/api/v3/admin/organizations", {
      auth,
      body: { login: "acme2", admin: "someone-else" },
    });
    expect(other.status).toBe(422);
  });

  it("refuses a stranger 401 and a missing login 422, asking auth nothing", async () => {
    const w = fakeWorld();
    expect(
      (await call(w, "POST", "/api/v3/admin/users", { body: { login: "x" } }))
        .status,
    ).toBe(401);
    expect(
      (
        await call(w, "POST", "/api/v3/admin/users", {
          auth: "Bearer " + w.accounts.admin.token,
          body: {},
        })
      ).status,
    ).toBe(422);
    expect(w.sent.filter((s) => s.path === "/service/accounts")).toEqual([]);
  });
});

describe("agents", () => {
  it("makes the caller's agent and answers its token once", async () => {
    const w = fakeWorld();
    const r = await call(w, "POST", "/api/v3/user/agents", {
      auth: "Bearer " + w.accounts.person.token,
      body: { name: "scout" },
    });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({
      type: "Bot",
      // No display name given: null, as the list names it (githost#11).
      name: null,
      token: "ghp_agentnew",
      token_expires_at: "2033-05-18T03:33:20.000Z",
    });
    const made = w.sent.find((s) => s.to === "account" && s.path === "/agents");
    expect(made?.authorization).toMatch(/^Bearer \S+$/);
  });

  it("makes an agent's agent at its owner, and answers its creator, chain, grant and budget", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.agent.token;
    const grant = {
      permissions: { contents: "read" },
      repositories: ["acceptance/pin"],
      budget_usd: 2.5,
    };
    const r = await call(w, "POST", "/api/v3/user/agents", {
      auth,
      body: { name: "worker", display_name: "The Worker", grant },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    // Named as the list names it: the display name, not the login (githost#11).
    expect(r.body).toMatchObject({ name: "The Worker" });
    const made = w.sent.find((s) => s.to === "account" && s.path === "/agents");
    // scout's owner is mona (101): the new agent is hers too.
    expect(made?.name).toBe("a101");
    expect(made?.body).toMatchObject({ budget: 2_500_000 });
    expect(r.body).toMatchObject({
      creator: { login: "mona", id: 101 },
      chain: [{ login: "mona", id: 101, type: "User" }],
      grant: {
        permissions: { contents: "read" },
        repositories: ["acceptance/pin"],
        refs: null,
        paths: null,
        expires_at: null,
      },
      budget: { budget_usd: 2.5, spent_usd: 0, headroom_usd: 2.5 },
    });

    const org = await call(w, "POST", "/api/v3/orgs/acceptance/agents", {
      auth,
      body: { name: "worker", grant },
    });
    expect(org.status).toBe(403);
    expect(org.body).toMatchObject({
      message: "agents make agents through POST /api/v3/user/agents",
    });
  });

  it("makes an organization's agent at the organization, 404 for a login that isn't one", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    const r = await call(w, "POST", "/api/v3/orgs/acceptance/agents", {
      auth,
      body: { name: "builder" },
    });
    expect(r.status).toBe(201);
    expect(
      (
        await call(w, "POST", "/api/v3/orgs/mona/agents", {
          auth,
          body: { name: "builder" },
        })
      ).status,
    ).toBe(404);
  });

  it("gives either kind the grant asked for, its repositories as the caller reads them", async () => {
    for (const path of ["/user/agents", "/orgs/acceptance/agents"]) {
      const w = fakeWorld();
      const r = await call(w, "POST", "/api/v3" + path, {
        auth: "Bearer " + w.accounts.person.token,
        body: {
          name: "reader",
          grant: {
            permissions: { contents: "read" },
            repositories: ["acceptance/pin"],
            refs: ["main"],
            expires_at: "2030-01-01T00:00:00Z",
          },
        },
      });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      expect(
        w.sent.find((s) => s.to === "account" && s.path === "/agents")?.body,
      ).toEqual({
        name: "reader",
        displayName: null,
        budget: null,
        grant: {
          scopes: { contents: "read" },
          repos: [501],
          refs: ["main"],
          paths: null,
          expiresAt: Date.parse("2030-01-01T00:00:00Z"),
          makesRepos: false,
        },
      });
    }
  });

  it("refuses what it wouldn't do, making nothing: a budget, an unknown field, a half-said grant", async () => {
    const w = fakeWorld();
    const grant = { permissions: { contents: "read" }, repositories: "all" };
    for (const [body, said] of [
      [{ budget_usd: 5 }, "budget_usd"],
      [{ grant: { ...grant, budget_usd: 0 } }, "grant.budget_usd"],
      [{ login: "reader" }, "login"],
      [{ permissions: { contents: "read" } }, "permissions"],
      [{ grant: { ...grant, scopes: {} } }, "grant.scopes"],
      [{ grant: "read" }, "grant"],
      [{ grant: { permissions: {} } }, "grant.repositories"],
      [{ grant: { repositories: "all" } }, "permissions"],
      [
        { grant: { ...grant, repositories: ["nobody/secret"] } },
        "nobody/secret",
      ],
    ] as const)
      for (const path of ["/user/agents", "/orgs/acceptance/agents"]) {
        const r = await call(w, "POST", "/api/v3" + path, {
          auth: "Bearer " + w.accounts.person.token,
          body: { name: "reader", ...body },
        });
        expect(r.status, JSON.stringify(body)).toBe(422);
        expect(r.body).toMatchObject({
          message: expect.stringContaining(said) as unknown,
        });
      }
    expect(w.sent.some((s) => s.to === "account" && s.path === "/agents")).toBe(
      false,
    );
  });

  it("revokes and restores an agent at its own object; a restore answers a new token", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    const revoked = await call(
      w,
      "POST",
      "/api/v3/agents/acceptance/w/revoke",
      {
        auth,
      },
    );
    expect([revoked.status, revoked.body]).toMatchObject([
      200,
      { revoked: true },
    ]);
    const restored = await call(
      w,
      "POST",
      "/api/v3/agents/acceptance/w/restore",
      { auth },
    );
    expect(restored.body).toMatchObject({
      revoked: false,
      token: "ghp_agentnew",
    });
    expect(
      w.sent.filter((s) => s.to === "account").map((s) => [s.method, s.path]),
    ).toEqual([
      ["GET", "/agents/w"],
      ["POST", "/revoke"],
      // The second request's seal comes from the cache: charged to the account at its Account.
      ["POST", "/rate/charge"],
      ["GET", "/agents/w"],
      ["POST", "/restore"],
    ]);
  });
});

describe("managing an organization's agents", () => {
  const grant = {
    permissions: { issues: "write" },
    repositories: ["acceptance/pin"],
  };

  it("makes one with a grant in a token's shape, its repositories as the caller reads them", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    const make = (asked: unknown) =>
      call(w, "POST", "/api/v3/orgs/acceptance/agents", {
        auth,
        body: { name: "builder", grant: asked },
      });
    expect((await make({ ...grant, refs: ["main"] })).status).toBe(201);
    expect(
      w.sent.find((s) => s.to === "account" && s.path === "/agents")?.body,
    ).toEqual({
      name: "builder",
      displayName: null,
      budget: null,
      grant: {
        scopes: { issues: "write" },
        repos: [501],
        refs: ["main"],
        paths: null,
        expiresAt: null,
        makesRepos: false,
      },
    });
    // What it may start agents on goes as given, for auth to check the names.
    expect(
      (
        await make({
          ...grant,
          models: ["claude-sonnet-5-5"],
          max_effort: "high",
        })
      ).status,
    ).toBe(201);
    expect(
      w.sent.filter((s) => s.to === "account" && s.path === "/agents").at(-1)
        ?.body,
    ).toMatchObject({
      grant: { models: ["claude-sonnet-5-5"], effort: "high" },
    });
    // Every repository is said, never left out; one the caller can't read isn't there.
    for (const wrong of [
      { ...grant, models: "claude-sonnet-5-5" },
      { ...grant, max_effort: 3 },
      "all",
      { permissions: {} },
      { ...grant, repositories: ["nobody/secret"] },
      { ...grant, permissions: { issues: "admin" } },
    ])
      expect((await make(wrong)).status, JSON.stringify(wrong)).toBe(422);
    expect(
      w.sent.filter((s) => s.to === "account" && s.path === "/agents").length,
    ).toBe(2);
  });

  it("replaces an agent's token at its own object, the new one answered once", async () => {
    const w = fakeWorld();
    const r = await call(w, "POST", "/api/v3/agents/acceptance/w/token", {
      auth: "Bearer " + w.accounts.person.token,
    });
    expect([r.status, r.body]).toMatchObject([
      201,
      {
        revoked: false,
        token: "ghp_agentnew",
        token_expires_at: "2033-05-18T03:33:20.000Z",
      },
    ]);
    expect(
      w.sent.filter((s) => s.to === "account").map((s) => [s.method, s.path]),
    ).toEqual([
      ["GET", "/agents/w"],
      ["POST", "/tokens/replace"],
    ]);
  });

  it("reads an agent's grant, naming only the repositories the caller reads", async () => {
    const w = fakeWorld();
    const r = await call(w, "GET", "/api/v3/agents/acceptance/w/grant", {
      auth: "Bearer " + w.accounts.person.token,
    });
    expect([r.status, r.body]).toMatchObject([
      200,
      {
        version: 3,
        grant: {
          permissions: { contents: "write" },
          repositories: ["acceptance/pin"],
          refs: null,
          paths: null,
          expires_at: null,
        },
        unlisted_repositories: 1,
      },
    ]);
  });

  it("sets an agent's grant on the version it read, or takes it away", async () => {
    const w = fakeWorld();
    const put = (body: unknown) =>
      call(w, "PUT", "/api/v3/agents/acceptance/w/grant", {
        auth: "Bearer " + w.accounts.person.token,
        body,
      });
    const set = await put({ version: 3, grant });
    expect([set.status, set.body]).toMatchObject([
      200,
      {
        grant: {
          permissions: { issues: "write" },
          repositories: ["acceptance/pin"],
        },
        unlisted_repositories: 0,
      },
    ]);
    expect((await put({ version: 4, grant: null })).status).toBe(200);
    const sent = () =>
      w.sent.filter((s) => s.method === "PUT" && s.path === "/grant");
    expect(sent().map((s) => s.body)).toEqual([
      {
        version: 3,
        grant: {
          scopes: { issues: "write" },
          repos: [501],
          refs: null,
          paths: null,
          expiresAt: null,
          makesRepos: false,
        },
      },
      { version: 4, grant: null },
    ]);
    // Neither is guessed when it's left out, and a budget isn't taken and dropped.
    for (const wrong of [
      { grant },
      { version: 3 },
      { version: 3, grant: { ...grant, budget_usd: 5 } },
    ])
      expect((await put(wrong)).status, JSON.stringify(wrong)).toBe(422);
    expect(sent().length).toBe(2);
  });

  it("goes to auth on a fine-grained token with agents: write, which restores and retires nothing; any other is refused here", async () => {
    const w = fakeWorld();
    const status = async (as: "manager" | "wide", path: string) =>
      (
        await call(w, "POST", "/api/v3" + path, {
          auth: "Bearer " + w.accounts[as].token,
          body: { name: "builder", grant },
        })
      ).status;
    for (const [as, answer] of [
      ["manager", 200],
      ["wide", 403],
    ] as const)
      expect(
        (
          await call(w, "PUT", "/api/v3/agents/acceptance/w/grant", {
            auth: "Bearer " + w.accounts[as].token,
            body: { version: 3, grant },
          })
        ).status,
        as,
      ).toBe(answer);
    const made = "/orgs/acceptance/agents";
    const agent = "/agents/acceptance/w";
    expect(await status("manager", made)).toBe(201);
    expect(await status("manager", agent + "/token")).toBe(201);
    expect(await status("manager", agent + "/revoke")).toBe(200);
    for (const path of [
      "/user/agents",
      agent + "/restore",
      "/users/acceptance/w/retire",
    ])
      expect(await status("manager", path), path).toBe(403);
    for (const path of [made, agent + "/token", agent + "/revoke"])
      expect(await status("wide", path), path).toBe(403);
  });
});

describe("POST /api/v3/admin/users/:username/authorizations", () => {
  it("makes the caller's own full token at their Account object, on the bearer's own text", async () => {
    const w = fakeWorld();
    const r = await call(w, "POST", "/api/v3/admin/users/mona/authorizations", {
      auth: "Bearer " + w.accounts.admin.token,
      body: { scopes: ["repo"], note: "demo seed" },
    });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({
      token: "ghp_impersonated1",
      token_last_eight: "sonated1",
      note: "demo seed",
      scopes: ["repo"],
      expires_at: new Date(1_707_776_000_000).toISOString(),
      user: { id: 101, login: "mona", type: "User" },
    });
    // auth checks it's a session the person signed in to; a seal couldn't show it.
    const made = w.sent.find((s) => s.path === "/tokens/full");
    expect([made?.name, made?.method]).toEqual(["a101", "POST"]);
    expect(made?.authorization).toBe("Bearer " + w.accounts.admin.token);
    expect(made?.body).toEqual({
      name: "demo seed",
      expires: { kind: "default" },
    });
  });

  it("refuses making someone else's, an administrator's, another person's or an agent's call alike, before Account", async () => {
    const w = fakeWorld();
    for (const [who, login] of [
      ["admin", "acceptance-agents"],
      ["person", "mona"],
      ["agent", "mona"],
    ] as const) {
      const r = await call(
        w,
        "POST",
        `/api/v3/admin/users/${login}/authorizations`,
        { auth: "Bearer " + w.accounts[who].token, body: {} },
      );
      expect(r.status).toBe(403);
    }
    expect(w.sent.filter((s) => s.path === "/tokens/full")).toEqual([]);
  });

  it("refuses an organization 422, no such login 404 and a stranger 401, before Account", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    const org = await call(
      w,
      "POST",
      "/api/v3/admin/users/acceptance/authorizations",
      { auth, body: {} },
    );
    expect(org.status).toBe(422);
    const none = await call(
      w,
      "POST",
      "/api/v3/admin/users/nobody/authorizations",
      {
        auth,
        body: {},
      },
    );
    expect(none.status).toBe(404);
    const anon = await call(
      w,
      "POST",
      "/api/v3/admin/users/mona/authorizations",
      {
        body: {},
      },
    );
    expect(anon.status).toBe(401);
    expect(w.sent.filter((s) => s.path.startsWith("/tokens"))).toEqual([]);
  });
});

describe("an organization's placeholder agents", () => {
  const placeholderAnswer = (created: boolean) => ({
    status: created ? 201 : 200,
    body: {
      agent: {
        accountId: 2 ** 40 + 7,
        ownerId: 3,
        name: "sweep-account",
        login: "octo-org/sweep-account",
        revoked: false,
      },
      created,
    },
  });

  it("asks the organization's Account on the caller's seal, with the identity's time, and answers what it made", async () => {
    const w = fakeWorld({
      account: (s) =>
        s.path === "/agents/placeholders" ? placeholderAnswer(true) : undefined,
    });
    const r = await call(
      w,
      "POST",
      "/api/v3/orgs/octo-org/agents/placeholders",
      {
        auth: "Bearer " + w.accounts.person.token,
        body: { name: "sweep-account", created_at: "2025-06-01T00:00:00Z" },
      },
    );
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body).toMatchObject({
      login: "octo-org/sweep-account",
      type: "Bot",
      placeholder: true,
      created: true,
    });
    expect(r.body).not.toHaveProperty("token");
    const sent = w.sent.find((s) => s.path === "/agents/placeholders");
    expect(sent?.name).toBe("a3");
    expect(sent?.body).toEqual({
      name: "sweep-account",
      createdAt: Date.UTC(2025, 5, 1),
    });
  });

  it("answers 200 for one made already, and refuses a bad time, an unknown field or a person's account", async () => {
    const w = fakeWorld({
      account: (s) =>
        s.path === "/agents/placeholders"
          ? placeholderAnswer(false)
          : undefined,
    });
    const at = (org: string, body: unknown) =>
      call(w, "POST", "/api/v3/orgs/" + org + "/agents/placeholders", {
        auth: "Bearer " + w.accounts.person.token,
        body,
      });
    expect((await at("octo-org", { name: "sweep-account" })).status).toBe(200);
    expect(
      (await at("octo-org", { name: "x", created_at: "yesterday" })).status,
    ).toBe(422);
    expect((await at("octo-org", { name: "x", grant: null })).status).toBe(422);
    expect((await at("mona", { name: "x" })).status).toBe(404);
  });
});
