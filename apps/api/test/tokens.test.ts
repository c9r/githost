// Fine-grained tokens over REST through api (src/rest/tokens-ops.ts), and an agent's retirement
// (src/rest/principals-ops.ts postRetire): auth's routes at the account on the caller's seal, main's
// shapes back, repositories by name.
import { describe, expect, it } from "vitest";
import { fakeWorld } from "./fakes.ts";
import { call } from "./http.ts";
import { TOKEN_ID, tokenAccount } from "./token-fakes.ts";

const world = () => fakeWorld({ account: tokenAccount });
const toAccount = (w: ReturnType<typeof world>) =>
  w.sent
    .filter((s) => s.to === "account" && s.path !== "/rate/charge")
    .map((s) => [s.name, s.method, s.path]);

describe("REST v3 tokens", () => {
  it("lists an agent's tokens in main's shape, repositories by name, cut when auth cut", async () => {
    const w = world();
    const r = await call(w, "GET", "/api/v3/users/mona/scout/tokens", {
      auth: "Bearer " + w.accounts.person.token,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toEqual([
      {
        id: TOKEN_ID,
        name: "ci",
        full_access: false,
        permissions: { contents: "write" },
        repositories: ["acceptance/pin"],
        organization: null,
        refs: null,
        paths: null,
        expires_at: new Date(2_000_000_000_000).toISOString(),
        last_used_at: null,
        revoked_at: null,
        created_at: new Date(1_700_000_000_000).toISOString(),
      },
    ]);
    expect(r.headers.get("x-githost-truncated")).toBe("true");
    expect(toAccount(w)).toEqual([
      ["a" + String(2 ** 40 + 1025), "GET", "/tokens"],
    ]);
  });

  it("mints one with its repositories as the caller reads them, the text once", async () => {
    const w = world();
    const r = await call(w, "POST", "/api/v3/user/tokens", {
      auth: "Bearer " + w.accounts.person.token,
      body: {
        name: "new",
        permissions: { contents: "write" },
        repositories: ["acceptance/pin"],
        expires_at: "2030-01-01T00:00:00Z",
      },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body).toMatchObject({
      name: "new",
      token: "ghp_secret",
      repositories: ["acceptance/pin"],
    });
    expect(w.sent.find((s) => s.path === "/tokens")?.body).toEqual({
      name: "new",
      full: false,
      permissions: { contents: "write" },
      repositories: [501],
      refs: null,
      paths: null,
      agentsOrg: null,
      expires: { kind: "at", at: Date.parse("2030-01-01T00:00:00Z") },
    });
  });

  it("refuses a limit it would ignore, and mints nothing", async () => {
    const w = world();
    const r = await call(w, "POST", "/api/v3/user/tokens", {
      auth: "Bearer " + w.accounts.person.token,
      body: {
        name: "s",
        permissions: { contents: "write" },
        ref_patterns: ["main"],
      },
    });
    expect(r.status).toBe(422);
    expect(toAccount(w).some(([, , path]) => path === "/tokens")).toBe(false);
  });

  it("without expires_at, a token takes auth's default for whoever holds it, and null is never", async () => {
    const w = world();
    const body = { name: "s", permissions: {} };
    await call(w, "POST", "/api/v3/users/mona/scout/tokens", {
      auth: "Bearer " + w.accounts.person.token,
      body,
    });
    for (const asked of [body, { ...body, expires_at: null }])
      await call(w, "POST", "/api/v3/user/tokens", {
        auth: "Bearer " + w.accounts.person.token,
        body: asked,
      });
    expect(
      w.sent
        .filter((s) => s.path === "/tokens" && s.method === "POST")
        .map((s): unknown => Reflect.get(Object(s.body), "expires")),
    ).toEqual([{ kind: "default" }, { kind: "default" }, { kind: "never" }]);
  });

  it("mints one that manages an organization's agents, named by its login both ways", async () => {
    const w = world();
    const auth = "Bearer " + w.accounts.person.token;
    const organization = {
      login: "acceptance",
      permissions: { agents: "write" },
    };
    const body = {
      name: "enroll",
      permissions: { contents: "write" },
      repositories: ["acceptance/pin"],
      expires_at: null,
    };
    const r = await call(w, "POST", "/api/v3/user/tokens", {
      auth,
      body: { ...body, organization },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body).toMatchObject({ organization, expires_at: null });
    expect(w.sent.find((s) => s.path === "/tokens")?.body).toMatchObject({
      full: false,
      agentsOrg: expect.any(Number) as unknown,
    });
    // Nothing but the one permission, and only for an organization there is.
    for (const wrong of [
      "acceptance",
      { login: "acceptance" },
      { login: "acceptance", permissions: {} },
      { login: "acceptance", permissions: { agents: "read" } },
      {
        login: "acceptance",
        permissions: { agents: "write", members: "read" },
      },
      { login: "mona", permissions: { agents: "write" } },
      { login: "nobody", permissions: { agents: "write" } },
    ])
      expect(
        (
          await call(w, "POST", "/api/v3/user/tokens", {
            auth,
            body: { ...body, organization: wrong },
          })
        ).status,
        JSON.stringify(wrong),
      ).toBe(422);
    expect(
      w.sent.filter((s) => s.path === "/tokens" && s.method === "POST").length,
    ).toBe(1);
  });

  it("refuses a repository the caller can't read before minting", async () => {
    const w = world();
    const r = await call(w, "POST", "/api/v3/user/tokens", {
      auth: "Bearer " + w.accounts.person.token,
      body: { name: "x", permissions: {}, repositories: ["nobody/secret"] },
    });
    expect(r.status).toBe(422);
    expect(w.sent.some((s) => s.path === "/tokens")).toBe(false);
  });

  it("lists the agents one made or issued a token for, by name, a page at a time", async () => {
    const w = world();
    const path = "/api/v3/user/tokens/" + TOKEN_ID + "/agents";
    const auth = "Bearer " + w.accounts.person.token;
    const r = await call(w, "GET", path + "?after=5&limit=2", { auth });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const last = 2 ** 40 + 999_999;
    expect(r.body).toEqual({
      agents: [
        {
          login: "mona/scout",
          id: 2 ** 40 + 1025,
          at: new Date(1_700_000_000_000).toISOString(),
        },
        // One the directory no longer names.
        {
          login: null,
          id: last,
          at: new Date(1_700_000_000_001).toISOString(),
        },
      ],
      next: last,
    });
    expect(toAccount(w)).toEqual([
      ["a102", "GET", "/tokens/" + TOKEN_ID + "/agents?after=5&limit=2"],
    ]);
    expect((await call(w, "GET", path + "?limit=x", { auth })).status).toBe(
      422,
    );
    expect((await call(w, "GET", path, {})).status).toBe(401);
  });

  it("lists the runners one registered, with whose each is, a page at a time", async () => {
    const w = world();
    const path = "/api/v3/user/tokens/" + TOKEN_ID + "/runners";
    const auth = "Bearer " + w.accounts.person.token;
    const r = await call(w, "GET", path + "?after=09&limit=2", { auth });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toEqual({
      runners: [
        {
          id: "0a",
          name: "laptop",
          owner: "mona",
          at: new Date(1_700_000_000_000).toISOString(),
        },
        // An owner the directory no longer names.
        {
          id: "0b",
          name: "ci",
          owner: null,
          at: new Date(1_700_000_000_001).toISOString(),
        },
      ],
      next: "0b",
    });
    expect(toAccount(w)).toEqual([
      ["a102", "GET", "/tokens/" + TOKEN_ID + "/runners?after=09&limit=2"],
    ]);
    expect((await call(w, "GET", path, {})).status).toBe(401);
  });

  it("revokes one, 204; a stranger is refused", async () => {
    const w = world();
    const r = await call(w, "DELETE", "/api/v3/user/tokens/" + TOKEN_ID, {
      auth: "Bearer " + w.accounts.person.token,
    });
    expect(r.status).toBe(204);
    expect((await call(w, "GET", "/api/v3/user/tokens", {})).status).toBe(401);
  });
});

describe("REST v3 retire", () => {
  it("retires an agent at its Account on the caller's seal, 202", async () => {
    const w = fakeWorld();
    const r = await call(
      w,
      "POST",
      "/api/v3/users/acceptance-agents%2Fw/retire",
      {
        auth: "Bearer " + w.accounts.person.token,
        body: { reason: "done" },
      },
    );
    expect(r.status, JSON.stringify(r.body)).toBe(202);
    expect(r.body).toMatchObject({
      login: "acceptance-agents/w",
      retired: true,
    });
    expect(w.sent.find((s) => s.path === "/retire")?.body).toEqual({
      reason: "done",
    });
  });
});
