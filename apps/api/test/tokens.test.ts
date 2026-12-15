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

  it("an agent's token without expires_at never expires, as main's; a person's takes auth's default", async () => {
    const w = world();
    const body = { name: "s", permissions: {} };
    await call(w, "POST", "/api/v3/users/mona/scout/tokens", {
      auth: "Bearer " + w.accounts.person.token,
      body,
    });
    await call(w, "POST", "/api/v3/user/tokens", {
      auth: "Bearer " + w.accounts.person.token,
      body: { ...body, expires_at: null },
    });
    expect(
      w.sent
        .filter((s) => s.path === "/tokens" && s.method === "POST")
        .map((s): unknown => Reflect.get(Object(s.body), "expires")),
    ).toEqual([{ kind: "never" }, { kind: "default" }]);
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
    const r = await call(w, "POST", "/api/v3/users/acceptance%2Fw/retire", {
      auth: "Bearer " + w.accounts.person.token,
      body: { reason: "done" },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(202);
    expect(r.body).toMatchObject({ login: "acceptance/w", retired: true });
    expect(w.sent.find((s) => s.path === "/retire")?.body).toEqual({
      reason: "done",
    });
  });
});
