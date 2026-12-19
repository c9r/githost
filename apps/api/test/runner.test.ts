// The runner protocol at api (src/runner/runner-protocol.ts): the credential verified at its
// owner's Account and refused or shed before anything else, each call on to the runner's queue or
// the agent's Account on the runner's seal, main's wire on the way back, and the input checked and
// bounded before it crosses.
import { describe, expect, it } from "vitest";
import * as Credential from "@githost/auth/credential";
import { fakeWorld, type Answer, type Sent } from "./fakes.ts";
import { call } from "./http.ts";

const OWNER = 9;
const RUNNER = "rn-1";
const SEAL = "runner-seal";
const CREDENTIAL = Credential.mint("n", OWNER);
const AUTH = "Bearer " + CREDENTIAL;
const JOB = "0123456789abcdef";

/** An Account that verifies CREDENTIAL (and nothing else) and answers a session's token and appends. */
function account(extra?: (s: Sent) => Answer | undefined) {
  return (s: Sent): Answer | undefined => {
    if (s.method === "POST" && s.path === "/runner/verify")
      return s.authorization === AUTH
        ? { status: 200, body: { seal: SEAL, runner: RUNNER, ownerId: OWNER } }
        : {
            status: 401,
            body: { type: "bad_credentials", message: "Bad credentials" },
          };
    return extra?.(s);
  };
}

/** What reached the queue and the agent's Account, past the verify. */
const past = (sent: readonly Sent[]) =>
  sent
    .filter((s) => !(s.to === "account" && s.path === "/runner/verify"))
    .map((s) => [s.to, s.method, s.path, s.authorization]);

describe("the runner protocol's credential", () => {
  it("refuses none, a malformed one and one auth refuses with 401, charging the address for the bad ones", async () => {
    const w = fakeWorld({ account: account() });
    const none = await call(w, "POST", "/api/runner/jobs/take", { body: {} });
    expect(none.status).toBe(401);
    expect(none.body).toEqual({ error: "a runner credential is required" });
    expect(w.anon.keys).toEqual([]);
    const odd = await call(w, "POST", "/api/runner/jobs/take", {
      auth: "Bearer not-a-runner",
      body: {},
    });
    expect(odd.status).toBe(401);
    const bad = await call(w, "POST", "/api/runner/jobs/take", {
      auth: "Bearer " + Credential.mint("n", OWNER),
      body: {},
    });
    expect(bad.status).toBe(401);
    expect(bad.body).toEqual({ error: "bad runner credential" });
    expect(w.verify.keys.length).toBe(2);
    // Nothing reached a queue.
    expect(w.sent.filter((s) => s.to === "runner-queue")).toEqual([]);
  });

  it("answers 429 once the address is past its limit", async () => {
    const w = fakeWorld({ account: account(), verifyAllow: 1 });
    const bad = { auth: "Bearer " + Credential.mint("n", OWNER), body: {} };
    expect((await call(w, "POST", "/api/runner/report", bad)).status).toBe(401);
    expect((await call(w, "POST", "/api/runner/report", bad)).status).toBe(429);
  });

  it("doesn't charge the address for a credential that verifies", async () => {
    const w = fakeWorld({
      account: account(),
      runnerQueue: () => ({ status: 200, body: { job: null } }),
    });
    const r = await call(w, "POST", "/api/runner/jobs/take", {
      auth: AUTH,
      body: { wait: 0 },
    });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ job: null });
    expect(w.anon.keys).toEqual([]);
    expect(past(w.sent)).toEqual([
      ["runner-queue", "POST", "/jobs/take", "Bearer " + SEAL],
    ]);
    expect(w.sent.find((s) => s.to === "runner-queue")?.name).toBe(
      "r" + RUNNER,
    );
  });
});

describe("the runner protocol's calls", () => {
  it("takes once without a wait, and with one asks the channel a bounded number of times", async () => {
    const w = fakeWorld({
      account: account(),
      runnerQueue: (s) =>
        s.path === "/jobs/take"
          ? { status: 200, body: { job: null } }
          : undefined,
    });
    const r = await call(w, "POST", "/api/runner/jobs/take", {
      auth: AUTH,
      body: { wait: 1 },
    });
    expect(r.body).toEqual({ job: null });
    // The fake queue answers no socket: the take answers null at once, after one channel ask.
    expect(past(w.sent).map((x) => x[2])).toEqual(["/jobs/take", "/channel"]);
    for (const wait of [-1, "5", true])
      expect(
        (
          await call(w, "POST", "/api/runner/jobs/take", {
            auth: AUTH,
            body: { wait },
          })
        ).status,
      ).toBe(422);
  });

  it("acks a job with only what the protocol names, bounded", async () => {
    const w = fakeWorld({
      account: account(),
      runnerQueue: (s) =>
        s.path === `/jobs/${JOB}/ack`
          ? {
              status: 200,
              body: { job: { id: JOB, kind: "start", state: "done" } },
            }
          : undefined,
    });
    expect(
      (
        await call(w, "POST", "/api/runner/jobs/nope/ack", {
          auth: AUTH,
          body: { ok: true },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await call(w, "POST", `/api/runner/jobs/${JOB}/ack`, {
          auth: AUTH,
          body: {},
        })
      ).status,
    ).toBe(422);
    const r = await call(w, "POST", `/api/runner/jobs/${JOB}/ack`, {
      auth: AUTH,
      body: {
        ok: false,
        error: "x".repeat(2001),
        why: "lost",
        extra: "dropped",
        kept: Array.from({ length: 60 }, (_, i) => ({
          repo: "o/r" + String(i),
          result: "nothing",
          notes: ["a", "b", "c", "d"],
        })),
      },
    });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ job: { id: JOB, kind: "start", state: "done" } });
    const sent = w.sent.find((s) => s.path === `/jobs/${JOB}/ack`);
    const body = sent?.body;
    expect(body).toMatchObject({ ok: false, why: "lost" });
    expect(body).not.toHaveProperty("error");
    expect(body).not.toHaveProperty("extra");
    const kept: unknown = Reflect.get(Object(body), "kept");
    expect(kept).toHaveLength(50);
    expect(kept).toContainEqual({
      repo: "o/r0",
      result: "nothing",
      notes: ["a", "b", "c"],
    });
    expect(kept).not.toContainEqual(expect.objectContaining({ repo: "o/r50" }));
  });

  it("names the repository a kept branch went to, from the URL its runner pushed to", async () => {
    const w = fakeWorld({
      account: account(),
      runnerQueue: (s) =>
        s.path === `/jobs/${JOB}/ack`
          ? {
              status: 200,
              body: { job: { id: JOB, kind: "stop", state: "done" } },
            }
          : undefined,
    });
    const r = await call(w, "POST", `/api/runner/jobs/${JOB}/ack`, {
      auth: AUTH,
      body: {
        ok: true,
        kept: [
          {
            repo: ".",
            url: "https://githost.example/ann/site.git",
            result: "kept",
            ref: "ended/ann/20261216T052041Z",
            sha: "a".repeat(40),
          },
          {
            repo: "tools",
            url: "https://githost.example/githost/ann/tools.git",
            result: "nothing",
          },
          { repo: "plain", url: "not a url", result: "failed" },
          { repo: "bare", url: "https://githost.example/", result: "failed" },
        ],
      },
    });
    expect(r.status).toBe(200);
    const body = w.sent.find((s) => s.path === `/jobs/${JOB}/ack`)?.body;
    expect(Reflect.get(Object(body), "kept")).toEqual([
      {
        repo: ".",
        repository: "ann/site",
        ref: "ended/ann/20261216T052041Z",
        sha: "a".repeat(40),
      },
      { repo: "tools", repository: "githost/ann/tools", result: "nothing" },
      { repo: "plain", result: "failed" },
      { repo: "bare", result: "failed" },
    ]);
  });

  it("refuses a report past its caps before the queue, and a session's state but running or asleep", async () => {
    const w = fakeWorld({
      account: account(),
      runnerQueue: (s) =>
        s.path === "/report"
          ? { status: 200, body: { stop: ["s-2"], unknown: [] } }
          : s.path === "/sessions/s-1/state"
            ? { status: 204, body: null }
            : undefined,
    });
    const many = Array.from({ length: 201 }, (_, i) => ({
      session: "s" + String(i),
      agent: "o/a",
      state: "running",
    }));
    expect(
      (
        await call(w, "POST", "/api/runner/report", {
          auth: AUTH,
          body: { sessions: many },
        })
      ).status,
    ).toBe(413);
    expect(
      (
        await call(w, "POST", "/api/runner/report", {
          auth: AUTH,
          body: { sessions: [{ session: "s-1", agent: "o/a", state: "gone" }] },
        })
      ).status,
    ).toBe(422);
    expect(w.sent.filter((s) => s.to === "runner-queue")).toEqual([]);
    const r = await call(w, "POST", "/api/runner/report", {
      auth: AUTH,
      body: {
        sessions: [{ session: "s-1", agent: "o/a", state: "running" }],
        folders: [],
      },
    });
    expect(r.body).toEqual({ stop: ["s-2"], unknown: [] });
    expect(
      (
        await call(w, "POST", "/api/runner/sessions/s-1/state", {
          auth: AUTH,
          body: { state: "ended" },
        })
      ).status,
    ).toBe(422);
    const st = await call(w, "POST", "/api/runner/sessions/s-1/state", {
      auth: AUTH,
      body: { state: "asleep" },
    });
    expect(st.status).toBe(200);
    expect(w.sent.at(-1)).toMatchObject({
      to: "runner-queue",
      method: "PUT",
      path: "/sessions/s-1/state",
      body: { state: "asleep" },
    });
  });

  it("mints a session's token at its agent, on the runner's seal, and refuses one that ended", async () => {
    let refused: string | null = null;
    const w = fakeWorld({
      account: account((s) =>
        s.path === "/session/token?session=s-1"
          ? refused === null
            ? { status: 200, body: { token: "ghs_x", expiresAt: 3_600_500 } }
            : { status: 200, body: { refused } }
          : undefined,
      ),
      runnerQueue: (s) =>
        s.path === "/sessions/s-1/agent"
          ? { status: 200, body: { agentId: 2 ** 40 + 5 } }
          : undefined,
    });
    const r = await call(w, "POST", "/api/runner/sessions/s-1/token", {
      auth: AUTH,
    });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ token: "ghs_x", expires_at: 3600 });
    expect(past(w.sent)).toEqual([
      ["runner-queue", "GET", "/sessions/s-1/agent", "Bearer " + SEAL],
      ["account", "GET", "/session/token?session=s-1", "Bearer " + SEAL],
    ]);
    refused = "ended";
    expect(
      (await call(w, "POST", "/api/runner/sessions/s-1/token", { auth: AUTH }))
        .status,
    ).toBe(409);
    refused = "no-session";
    expect(
      (await call(w, "POST", "/api/runner/sessions/s-1/token", { auth: AUTH }))
        .status,
    ).toBe(404);
    // A session not on this runner's queue: 404, and its agent is never asked.
    const n = w.sent.length;
    expect(
      (await call(w, "POST", "/api/runner/sessions/s-9/token", { auth: AUTH }))
        .status,
    ).toBe(404);
    expect(w.sent.slice(n).map((s) => s.to)).toEqual([
      "account",
      "runner-queue",
    ]);
  });

  it("appends a transcript at its end, refusing an append past 4 MiB before any call", async () => {
    let appended: Answer = { status: 200, body: { bytes: 3, final: false } };
    const w = fakeWorld({
      account: account((s) =>
        s.method === "POST" && s.path.startsWith("/transcripts/s-1?")
          ? appended
          : undefined,
      ),
      runnerQueue: (s) =>
        s.path === "/sessions/s-1/agent"
          ? { status: 200, body: { agentId: 2 ** 40 + 5 } }
          : undefined,
    });
    const path = "/api/runner/sessions/s-1/transcript";
    const r = await call(w, "PUT", path + "?offset=0", {
      auth: AUTH,
      raw: "a\n\n",
    });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ bytes: 3, final: false });
    expect(w.sent.at(-1)?.path).toBe("/transcripts/s-1?start=0");
    expect((await call(w, "PUT", path, { auth: AUTH, raw: "x" })).status).toBe(
      422,
    );
    const n = w.sent.length;
    const big = await call(w, "PUT", path + "?offset=0", {
      auth: AUTH,
      raw: "x".repeat(4 * 1024 * 1024 + 1),
    });
    expect(big.status).toBe(413);
    expect(w.sent.slice(n).map((s) => s.to)).toEqual(["account"]);
    appended = { status: 200, body: { have: 7 } };
    const behind = await call(w, "PUT", path + "?offset=3", {
      auth: AUTH,
      raw: "x",
    });
    expect(behind.status).toBe(409);
    expect(behind.body).toMatchObject({ have: 7 });
    appended = { status: 200, body: { refused: "closed" } };
    const closed = await call(w, "PUT", path + "?offset=7&final=1", {
      auth: AUTH,
      raw: "",
    });
    expect(closed.status).toBe(409);
    expect(closed.body).toMatchObject({ final: true });
    expect(w.sent.at(-1)?.path).toBe("/transcripts/s-1?start=7&final=true");
  });

  it("says where its sessions find MCP, a host apart from the API's", async () => {
    const w = fakeWorld({
      account: account(),
      runnerQueue: () => ({
        status: 200,
        body: {
          runner: {
            runnerId: RUNNER,
            ownerId: OWNER,
            ownerType: "User",
            name: "box",
            kind: "local",
            capacity: 2,
            agentId: null,
          },
          sessions: [],
          openJobs: 0,
        },
      }),
    });
    const r = await call(w, "GET", "/api/runner", { auth: AUTH });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      mcp_url: "http://mcp.localhost:7800/mcp",
      open_jobs: 0,
    });
  });

  it("says since when a container's agent shouldn't be running, asked at the agent with the runner's seal", async () => {
    const ends = {
      revokedAt: null,
      retiredAt: null,
      stoppedAt: 4,
      spentAt: 5,
      remoteControl: false,
      remoteControlBy: null,
    };
    const w = fakeWorld({
      account: account((s) =>
        s.path === "/session/ends" ? { status: 200, body: ends } : undefined,
      ),
      runnerQueue: () => ({
        status: 200,
        body: {
          runner: {
            runnerId: RUNNER,
            ownerId: OWNER,
            ownerType: "User",
            name: "ann",
            kind: "container",
            capacity: 1,
            agentId: 2 ** 40 + 5,
          },
          sessions: [],
          openJobs: 0,
        },
      }),
    });
    const r = await call(w, "GET", "/api/runner", { auth: AUTH });
    expect(r.body).toMatchObject({
      ends: { revoked_at: null, retired_at: null, stopped_at: 4, spent_at: 5 },
    });
    expect(past(w.sent).at(-1)).toEqual([
      "account",
      "GET",
      "/session/ends",
      "Bearer " + SEAL,
    ]);
  });

  it("passes on why a session sleeps, and not why one runs", async () => {
    const w = fakeWorld({
      account: account(),
      runnerQueue: () => ({ status: 204, body: null }),
    });
    for (const state of ["asleep", "running"])
      await call(w, "POST", "/api/runner/sessions/s-1/state", {
        auth: AUTH,
        body: { state, why: "API Error: 400" },
      });
    expect(
      w.sent.filter((s) => s.to === "runner-queue").map((s) => s.body),
    ).toEqual([
      { state: "asleep", why: "API Error: 400" },
      { state: "running" },
    ]);
  });

  it("answers 404 for a path or method the protocol doesn't serve", async () => {
    const w = fakeWorld({ account: account() });
    for (const [m, p] of [
      ["PUT", "/api/runner"],
      ["GET", "/api/runner/jobs/take"],
      ["POST", "/api/runner/nope"],
    ] as const)
      expect((await call(w, m, p, { auth: AUTH })).status).toBe(404);
  });
});

describe("a computer removing itself", () => {
  /** An Account that verifies CREDENTIAL and lets it leave once, as auth's revoke does. */
  function leaving() {
    let left = false;
    const refused = {
      status: 401,
      body: { type: "bad_credentials", message: "Bad credentials" },
    };
    return (s: Sent): Answer | undefined => {
      if (s.path !== "/runner/verify" && s.path !== "/runner/leave")
        return undefined;
      if (s.authorization !== AUTH || left) return refused;
      if (s.path === "/runner/verify")
        return {
          status: 200,
          body: { seal: SEAL, runner: RUNNER, ownerId: OWNER },
        };
      left = true;
      return { status: 204, body: null };
    };
  }

  it("answers 204 after auth's leave on its credential and its queue's revoke on its seal, then 401", async () => {
    const w = fakeWorld({
      account: leaving(),
      runnerQueue: (s) =>
        s.path === "/revoke" ? { status: 204, body: null } : undefined,
    });
    const r = await call(w, "DELETE", "/api/runner", { auth: AUTH });
    expect(r.status).toBe(204);
    expect(
      w.sent.map((s) => [s.to, s.method, s.path, s.name, s.authorization]),
    ).toEqual([
      ["account", "POST", "/runner/verify", "a" + String(OWNER), AUTH],
      ["account", "POST", "/runner/leave", "a" + String(OWNER), AUTH],
      ["runner-queue", "POST", "/revoke", "r" + RUNNER, "Bearer " + SEAL],
    ]);
    expect(w.verify.keys).toEqual([]);
    const again = await call(w, "DELETE", "/api/runner", { auth: AUTH });
    expect(again.status).toBe(401);
    expect(again.body).toEqual({ error: "bad runner credential" });
    expect(w.verify.keys.length).toBe(1);
    expect(w.sent.filter((s) => s.path === "/revoke")).toHaveLength(1);
  });

  it("reads no runner id from the request: the queue revoked is the one verify named", async () => {
    const w = fakeWorld({
      account: leaving(),
      runnerQueue: (s) =>
        s.path === "/revoke" ? { status: 204, body: null } : undefined,
    });
    const r = await call(w, "DELETE", "/api/runner", {
      auth: AUTH,
      body: { id: "rn-2", runner: "rn-2" },
    });
    expect(r.status).toBe(204);
    expect(
      w.sent.filter((s) => s.to === "runner-queue").map((s) => s.name),
    ).toEqual(["r" + RUNNER]);
    expect(w.sent.find((s) => s.path === "/runner/leave")?.body).toBeNull();
  });

  it("refuses a credential auth refuses, charging the address and revoking nothing", async () => {
    const w = fakeWorld({ account: leaving() });
    const off = Credential.mint("n", OWNER);
    const r = await call(w, "DELETE", "/api/runner", { auth: "Bearer " + off });
    expect(r.status).toBe(401);
    expect(w.verify.keys.length).toBe(1);
    expect(w.sent.filter((s) => s.path === "/runner/leave")).toEqual([]);
    expect(w.sent.filter((s) => s.to === "runner-queue")).toEqual([]);
  });

  it("charges the address and revokes no queue when auth refuses the leave itself", async () => {
    const w = fakeWorld({
      account: (s) =>
        s.path === "/runner/leave"
          ? {
              status: 401,
              body: { type: "bad_credentials", message: "Bad credentials" },
            }
          : account()(s),
    });
    const r = await call(w, "DELETE", "/api/runner", { auth: AUTH });
    expect(r.status).toBe(401);
    expect(w.verify.keys.length).toBe(1);
    expect(w.sent.filter((s) => s.to === "runner-queue")).toEqual([]);
  });

  it("answers 404 for an engine's claim: a container is its agent's", async () => {
    const w = fakeWorld({ account: leaving() });
    const r = await call(w, "DELETE", "/api/runner", {
      auth: "Bearer v1.claim",
      headers: { "x-githost-owner": String(OWNER) },
    });
    expect(r.status).toBe(404);
    expect(w.sent).toEqual([]);
  });
});
