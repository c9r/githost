// GET /api/me (src/rest/rest-ops.ts, @githost/rest/me): who the caller is in main's shape, with the
// commit identity an agent sets before anything else (docs/start/agent.md).
import { describe, expect, it } from "vitest";
import { fakeWorld } from "./fakes.ts";
import { call } from "./http.ts";

const accountCalls = (w: ReturnType<typeof fakeWorld>) =>
  w.sent.filter((s) => s.to === "account").map((s) => s.method + " " + s.path);

describe("GET /api/me", () => {
  it("answers a person with their commit identity at the instance's host, from their Account's whoami", async () => {
    const w = fakeWorld();
    const r = await call(w, "GET", "/api/me", {
      auth: "Bearer " + w.accounts.admin.token,
    });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      name: "mona",
      login: "mona",
      id: 101,
      type: "User",
      kind: "admin",
      admin: true,
      git: { name: "mona", email: "101+mona@noreply.localhost" },
    });
    expect(accountCalls(w)).toEqual(["GET /whoami"]);
  });

  it("answers an agent with its owner, creator, chain and session, a scoped login's / as . in its email", async () => {
    const w = fakeWorld();
    const r = await call(w, "GET", "/api/me", {
      auth: "Bearer " + w.accounts.agent.token,
    });
    expect(r.status).toBe(200);
    const id = 2 ** 40 + 1025;
    expect(r.body).toEqual({
      name: "mona/scout",
      login: "mona/scout",
      id,
      type: "Bot",
      kind: "agent",
      admin: false,
      session: "s-1",
      git: {
        name: "mona/scout",
        email: String(id) + "+mona.scout@noreply.localhost",
      },
      owner: { login: "mona", id: 101, type: "User" },
      creator: { login: "mona", id: 101 },
      chain: [{ login: "mona", id: 101, type: "User" }],
    });
    expect(accountCalls(w).sort()).toEqual(["GET /tree", "GET /whoami"]);
  });

  it("refuses a stranger (401) and a write (405)", async () => {
    const w = fakeWorld();
    expect((await call(w, "GET", "/api/me")).status).toBe(401);
    const post = await call(w, "POST", "/api/me", {
      auth: "Bearer " + w.accounts.admin.token,
    });
    expect(post.status).toBe(405);
  });
});
