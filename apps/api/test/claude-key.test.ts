// The Claude key over REST (src/rest/claude-key-ops.ts), which never answers it, and the engine's calls
// for an agent's container (src/runner/runner-protocol.ts): its claim and the owner it names reach
// auth's container routes at that owner, and nothing it isn't for.
import * as Credential from "@githost/auth/credential";
import { describe, expect, it } from "vitest";
import { fakeWorld, type Answer, type Sent } from "./fakes.ts";
import { call } from "./http.ts";

const KEY = "sk-ant-api03-a-stand-in";
const CLAIM = "Bearer v2.engine-claim.signature";
const OWNER = 9;

/** auth at an owner: its key given once, and one container's claim, taken. */
function account(s: Sent): Answer | undefined {
  if (s.path === "/claude-key")
    return s.method === "DELETE"
      ? { status: 204, body: null }
      : {
          status: 200,
          body: {
            key: { kind: "token", addedBy: 101, addedAt: 1000 },
            containers: true,
          },
        };
  if (s.path === "/usage/claude")
    return s.authorization === CLAIM
      ? { status: 200, body: { reports: 1, budget: null } }
      : { status: 401, body: { type: "claims-invalid", message: "No" } };
  if (s.path !== "/runner/container" && s.path !== "/claude/spend")
    return undefined;
  if (s.authorization !== CLAIM)
    return { status: 401, body: { type: "claims-invalid", message: "No" } };
  return s.path === "/claude/spend"
    ? {
        status: 200,
        body: { may: true, ownerId: OWNER, agentId: 77, box: "b1.sealed" },
      }
    : { status: 200, body: { seal: "seal", runner: "rn-1", ownerId: OWNER } };
}

/** The owner's keys object: its codespace secret, when a test gives it one. */
let runtime: { name: string; box: string } | null = null;
/** One it keeps that isn't for this agent. */
let notChosen: string | undefined;

const world = () =>
  fakeWorld({
    account,
    keys: (s) =>
      s.path === "/codespaces/claude/runtime"
        ? { status: 200, body: { runtime, notChosen } }
        : undefined,
    runnerQueue: (s) =>
      s.path === "/report"
        ? { status: 200, body: { stop: [], unknown: [] } }
        : s.path === "/ended"
          ? { status: 204, body: null }
          : undefined,
  });

const toAccount = (sent: readonly Sent[]) =>
  sent.filter((s) => s.to === "account" && s.path !== "/rate/charge");

describe("a Claude key over REST", () => {
  it("is given, seen and removed, at the person's account or an organization's, and never answered", async () => {
    for (const path of [
      "/api/v3/user/claude-key",
      "/api/v3/orgs/octo-org/claude-key",
    ]) {
      const w = world();
      const auth = "Bearer " + w.accounts.person.token;
      const given = await call(w, "PUT", path, { auth, body: { key: KEY } });
      expect(given.status, JSON.stringify(given.body)).toBe(200);
      const seen = await call(w, "GET", path, { auth });
      for (const r of [given, seen]) {
        expect(r.body).toEqual({
          key: {
            kind: "token",
            added_by: "mona",
            added_at: "1970-01-01T00:00:01Z",
          },
          containers: true,
        });
      }
      expect((await call(w, "DELETE", path, { auth })).status).toBe(204);
      expect(
        toAccount(w.sent).map((s) => [s.name, s.method, s.path, s.body]),
      ).toEqual(
        ["PUT", "GET", "DELETE"].map((method) => [
          path.includes("/orgs/") ? "a3" : "a102",
          method,
          "/claude-key",
          method === "PUT" ? { key: KEY } : null,
        ]),
      );
    }
  });

  it("refuses the anonymous, a body without one and other methods before auth", async () => {
    const w = world();
    const path = "/api/v3/user/claude-key";
    const auth = "Bearer " + w.accounts.person.token;
    expect((await call(w, "GET", path)).status).toBe(401);
    expect((await call(w, "PUT", path, { auth, body: {} })).status).toBe(422);
    expect((await call(w, "POST", path, { auth, body: {} })).status).toBe(405);
    expect(toAccount(w.sent)).toEqual([]);
  });
});

describe("the engine's call for a container", () => {
  it("is the runner's, on its claim, at the owner it names", async () => {
    const w = world();
    const r = await call(w, "POST", "/api/runner/report", {
      auth: CLAIM,
      headers: { "x-githost-owner": String(OWNER) },
      body: {},
    });
    expect(r.status).toBe(200);
    expect(w.sent.map((s) => [s.to, s.name, s.path, s.authorization])).toEqual([
      ["account", "a9", "/runner/container", CLAIM],
      ["runner-queue", "rrn-1", "/report", "Bearer seal"],
    ]);
  });

  it("is answered the owner's sealed key, on its claim alone", async () => {
    const w = world();
    const headers = { "x-githost-owner": String(OWNER) };
    const r = await call(w, "POST", "/api/runner/claude", {
      auth: CLAIM,
      headers,
    });
    expect(r.body).toEqual({ may: true, ownerId: OWNER, box: "b1.sealed" });
    // auth's spend, then the owner's keys object (no codespace secret there in this world).
    expect(w.subrequests()).toBe(2);
    // A runner's own credential, or a claim naming no owner, gets no such route.
    const person = "Bearer " + w.accounts.person.token;
    for (const sent of [
      { auth: person, headers },
      { auth: CLAIM },
      { auth: CLAIM, headers: { "x-githost-owner": "9e3" } },
    ])
      expect((await call(w, "POST", "/api/runner/claude", sent)).status).toBe(
        404,
      );
  });

  it("is answered the owner's own codespace secret over the old key, read at the owner's keys object", async () => {
    runtime = { name: "CLAUDE_CODE_OAUTH_TOKEN", box: "b1.secret" };
    try {
      const w = world();
      const r = await call(w, "POST", "/api/runner/claude", {
        auth: CLAIM,
        headers: { "x-githost-owner": String(OWNER) },
      });
      expect(r.body).toEqual({
        may: true,
        ownerId: OWNER,
        box: "b1.secret",
        name: "CLAUDE_CODE_OAUTH_TOKEN",
      });
      expect(
        w.sent
          .filter((s) => s.to === "keys")
          .map((s) => [s.name, s.path, s.body]),
      ).toEqual([["a9", "/codespaces/claude/runtime", { agentId: 77 }]]);
    } finally {
      runtime = null;
    }
  });

  it("is refused a secret its person hasn't chosen the agent for, and never falls back to the old key", async () => {
    notChosen = "ANTHROPIC_API_KEY";
    try {
      const w = world();
      const r = await call(w, "POST", "/api/runner/claude", {
        auth: CLAIM,
        headers: { "x-githost-owner": String(OWNER) },
      });
      expect(r.body).toMatchObject({ may: false, why: "no-key" });
      expect(JSON.stringify(r.body)).toContain("ANTHROPIC_API_KEY");
      expect(JSON.stringify(r.body)).not.toContain("b1.sealed");
    } finally {
      notChosen = undefined;
    }
  });

  it("takes what a container's call to Claude used to its agent, on its claim alone", async () => {
    const w = world();
    const headers = { "x-githost-owner": String(OWNER) };
    const used = {
      call: "c1",
      at: 5,
      usage: { model: "claude-opus-5-5", input: 1, output: 2 },
    };
    const path = "/api/runner/claude/used";
    const r = await call(w, "POST", path, {
      auth: CLAIM,
      headers,
      body: { agent: 77, ...used },
    });
    expect(r.status).toBe(200);
    expect(w.sent.map((s) => [s.to, s.name, s.path, s.authorization])).toEqual([
      ["account", "a77", "/usage/claude", CLAIM],
    ]);
    expect(w.sent.at(-1)?.body).toEqual(used);
    const n = w.sent.length;
    for (const sent of [
      { auth: "Bearer " + w.accounts.person.token, headers, body: used },
      { auth: CLAIM, body: { agent: 77, ...used } },
    ])
      expect((await call(w, "POST", path, sent)).status).toBe(404);
    expect(
      (await call(w, "POST", path, { auth: CLAIM, headers, body: used }))
        .status,
    ).toBe(400);
    expect(w.sent.slice(n)).toEqual([]);
  });

  it("says a container ended on its claim alone, and nobody's report says so", async () => {
    const w = world();
    const headers = { "x-githost-owner": String(OWNER) };
    const body = { cut: "it stopped" };
    const path = "/api/runner/ended";
    const r = await call(w, "POST", path, { auth: CLAIM, headers, body });
    expect(r.status).toBe(200);
    expect(w.sent.at(-1)).toMatchObject({ path: "/ended", body });
    const n = w.sent.length;
    for (const auth of [
      "Bearer " + w.accounts.person.token,
      "Bearer " + Credential.mint("n", OWNER),
    ])
      expect(
        (await call(w, "POST", path, { auth, headers, body })).status,
      ).toBe(404);
    expect(w.sent.slice(n)).toEqual([]);
    await call(w, "POST", "/api/runner/report", { auth: CLAIM, headers, body });
    expect(JSON.stringify(w.sent.at(-1)?.body)).not.toContain("it stopped");
  });

  it("is refused and charged like any bad credential", async () => {
    const w = world();
    for (const path of ["/api/runner/claude", "/api/runner/report"]) {
      const r = await call(w, "POST", path, {
        auth: "Bearer v2.forged.signature",
        headers: { "x-githost-owner": String(OWNER) },
        body: {},
      });
      expect(r.status).toBe(401);
      expect(r.body).toEqual({ error: "bad runner credential" });
    }
    expect(w.verify.keys).toHaveLength(2);
    expect(w.sent.filter((s) => s.to === "runner-queue")).toEqual([]);
  });
});
