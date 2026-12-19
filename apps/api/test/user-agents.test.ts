// The caller's own agents at main's /user/agents (src/rest/user-agents-ops.ts, @githost/rest/agents):
// a person's list with what each reaches, an agent's list of those it made, and a person revoking
// and restoring one of theirs, each at the owner's Account on the caller's seal.
import { describe, expect, it } from "vitest";
import { fakeWorld, type Sent } from "./fakes.ts";
import { call } from "./http.ts";

const SCOUT = 2 ** 40 + 77;

const calls = (sent: readonly Sent[], to: string) =>
  sent.filter((s) => s.to === to).map((s) => s.method + " " + s.path);

describe("GET /api/v3/user/agents", () => {
  it("lists a person's agents at their Account, with what each reaches from their Tenant", async () => {
    const w = fakeWorld();
    const r = await call(w, "GET", "/api/v3/user/agents", {
      auth: "Bearer " + w.accounts.admin.token,
    });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject([
      {
        login: "mona/scout",
        id: SCOUT,
        type: "Bot",
        name: "Scout",
        agent_owner: { login: "mona", type: "User" },
        created_at: "2026-12-01T00:00:00Z",
        revoked: false,
        repos_count: 2,
        pushed_at: "2026-12-02T00:00:00Z",
        last_active_at: "2026-12-03T00:00:00Z",
        session_now: {
          session: "s-1",
          moment: "failed",
          why: "turn",
          until: null,
          detail: "API Error: 529 overloaded",
          at: "2026-12-03T00:00:00Z",
        },
      },
    ]);
    expect(calls(w.sent, "account")).toContain("GET /agents?limit=30&skip=0");
    expect(calls(w.sent, "tenant")).toEqual([
      "GET /feed/agents?ids=" + String(SCOUT),
    ]);
  });

  it("lists an agent's own: those it made, at its owner's Account, by creator; a stranger is 401", async () => {
    const w = fakeWorld();
    const r = await call(w, "GET", "/api/v3/user/agents", {
      auth: "Bearer " + w.accounts.agent.token,
    });
    expect(r.status).toBe(200);
    const list = calls(w.sent, "account").filter((c) =>
      c.startsWith("GET /agents"),
    );
    expect(list).toHaveLength(1);
    expect(list[0]).toContain("creator=");
    expect(calls(w.sent, "tenant")).toEqual([]);
    expect((await call(w, "GET", "/api/v3/user/agents")).status).toBe(401);
  });
});

describe("GET /api/v3/user/agents?sort= (the listing rows)", () => {
  it("answers each row's creator, run, suspension, spend and status from the owner's Tenant in three calls", async () => {
    const w = fakeWorld();
    const r = await call(
      w,
      "GET",
      "/api/v3/user/agents?sort=changed&ready_for_you=true&per_page=50",
      { auth: "Bearer " + w.accounts.admin.token },
    );
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject([
      {
        login: "mona/scout",
        creator: { id: 101, login: "mona" },
        depth: 0,
        agents_count: 0,
        suspended: null,
        run: null,
        unreachable: null,
        machine: null,
        spend: null,
        status: null,
        status_withheld: true,
        ready_for_you: false,
        changed_at: null,
      },
    ]);
    // The owner's Tenant's listing and its activity counts; the owner's Account isn't asked.
    expect(calls(w.sent, "tenant")).toEqual([
      "GET /agents/listing?sort=changed&limit=50&ready=1",
      "GET /feed/agents?ids=" + String(SCOUT),
    ]);
    expect(
      calls(w.sent, "account").filter((c) => c.startsWith("GET /agents")),
    ).toEqual([]);
  });

  it("takes below= in tree order only, ready_for_you in changed order only", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    const tree = await call(
      w,
      "GET",
      "/api/v3/user/agents?sort=tree&below=mona%2Fscout",
      { auth },
    );
    expect(tree.status).toBe(200);
    expect(calls(w.sent, "tenant")).toContain(
      "GET /agents/listing?sort=tree&limit=30&below=scout",
    );
    for (const q of [
      "sort=changed&below=scout",
      "sort=tree&ready_for_you=true",
      "sort=oldest",
      "below=scout",
    ])
      expect(
        (await call(w, "GET", "/api/v3/user/agents?" + q, { auth })).status,
      ).toBe(422);
  });
});

describe("a person's agent revoked and restored", () => {
  it("revokes by name or owner/name at the agent's Account, and restores with its new token", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    for (const login of ["scout", "mona%2Fscout"]) {
      const r = await call(w, "DELETE", "/api/v3/user/agents/" + login, {
        auth,
      });
      expect(r.status).toBe(204);
    }
    expect(
      calls(w.sent, "account").filter((c) => c === "POST /revoke"),
    ).toHaveLength(2);
    const back = await call(w, "POST", "/api/v3/user/agents/scout/restore", {
      auth,
    });
    expect(back.status).toBe(200);
    expect(back.body).toMatchObject({
      type: "Bot",
      agent_owner: { login: "mona", type: "User" },
      revoked: false,
      token: "ghp_agentnew",
    });
  });

  it("refuses another owner's agent (404) and an agent caller (403), before any change", async () => {
    const w = fakeWorld();
    const other = await call(w, "DELETE", "/api/v3/user/agents/hubot%2Fscout", {
      auth: "Bearer " + w.accounts.admin.token,
    });
    expect(other.status).toBe(404);
    const agent = await call(w, "DELETE", "/api/v3/user/agents/scout", {
      auth: "Bearer " + w.accounts.agent.token,
    });
    expect(agent.status).toBe(403);
    expect(
      calls(w.sent, "account").filter((c) => c === "POST /revoke"),
    ).toEqual([]);
  });
});

describe("PATCH /api/v3/user/agents/:login {rate_limit}", () => {
  it("caps a person's agent's core and graphql at its Account, and clears them with null", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    const r = await call(w, "PATCH", "/api/v3/user/agents/scout", {
      auth,
      body: { rate_limit: { core: 100 } },
    });
    expect(r.status).toBe(200);
    // The login is the agent's, as auth's resolveAgent names it (the fake's names its owner "acceptance").
    expect(r.body).toEqual({
      login: "acceptance/scout",
      rate_limit: {
        core: 100,
        graphql: null,
      },
    });
    const cleared = await call(w, "PATCH", "/api/v3/user/agents/scout", {
      auth,
      body: { rate_limit: null },
    });
    expect(cleared.status).toBe(200);
    expect(cleared.body).toEqual({
      login: "acceptance/scout",
      rate_limit: null,
    });
    expect(
      calls(w.sent, "account").filter((c) => c === "PUT /rate"),
    ).toHaveLength(2);
  });

  it("refuses a missing or malformed cap (422), another owner's agent (404) and an agent caller (403)", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    for (const body of [
      {},
      { rate_limit: 5 },
      { rate_limit: { core: 0 } },
      { rate_limit: { graphql: 1.5 } },
      { rate_limit: { writes_per_minute: 1 } },
    ]) {
      const r = await call(w, "PATCH", "/api/v3/user/agents/scout", {
        auth,
        body,
      });
      expect(r.status).toBe(422);
    }
    const other = await call(w, "PATCH", "/api/v3/user/agents/hubot%2Fscout", {
      auth,
      body: { rate_limit: null },
    });
    expect(other.status).toBe(404);
    const agent = await call(w, "PATCH", "/api/v3/user/agents/scout", {
      auth: "Bearer " + w.accounts.agent.token,
      body: { rate_limit: null },
    });
    expect(agent.status).toBe(403);
    expect(calls(w.sent, "account").filter((c) => c === "PUT /rate")).toEqual(
      [],
    );
  });
});
