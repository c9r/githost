// The acceptance interface's three endpoints (src/acceptance), against fakes of auth, repo and the
// directory: the wire tests/api/acceptance.ts pins (paths, the admin token, bodies and status
// codes), what api sends each callee, and that an unknown writer or reader makes nothing.
import { describe, expect, it } from "vitest";
import {
  NEW_REPO_ID,
  READER_ID,
  SCOUT_ID,
  TAKEN_AGENT,
  WRITER_ID,
  claimAt,
  fakeWorld,
  update,
} from "./fakes.ts";
import { ADMIN_AUTH, ORIGIN, call } from "./http.ts";

const PATHS: readonly (readonly [string, string])[] = [
  ["POST", "/acceptance/agents"],
  ["POST", "/acceptance/repos"],
  ["GET", "/acceptance/repos/pin/log"],
];

describe("the admin token", () => {
  it("refuses no token, a wrong one, another scheme and an account's token with 401, calling no one", async () => {
    const w = fakeWorld();
    for (const [method, path] of PATHS)
      for (const auth of [
        undefined,
        "Bearer wrong",
        "Bearer " + w.accounts.admin.token,
        "Basic " + btoa("w:" + w.accounts.agent.token),
        ADMIN_AUTH + "x",
        ADMIN_AUTH.slice(0, -1),
        ADMIN_AUTH.replace("Bearer", "Basic"),
      ]) {
        const r = await call(w, method, path, {
          auth,
          body: method === "GET" ? undefined : { name: "x" },
        });
        expect([r.status, r.body], method + " " + path).toEqual([
          401,
          { error: "unauthorized" },
        ]);
      }
    expect(w.subrequests()).toBe(0);
  });

  it("isn't served at all without ACCEPTANCE_TOKEN: 404", async () => {
    const w = fakeWorld({ acceptanceToken: "" });
    for (const [method, path] of PATHS) {
      const r = await call(w, method, path, { auth: "Bearer " });
      expect([r.status, r.body]).toEqual([404, { error: "not found" }]);
    }
  });

  it("answers 404 for any other /acceptance path or method", async () => {
    const w = fakeWorld();
    for (const [method, path] of [
      ["GET", "/acceptance/agents"],
      ["GET", "/acceptance/repos"],
      ["POST", "/acceptance/repos/pin/log"],
      ["GET", "/acceptance/repos/pin"],
      ["GET", "/acceptance/repos/pin/log/x"],
    ] as const) {
      const r = await call(w, method, path, { auth: ADMIN_AUTH });
      expect([r.status, r.body], method + " " + path).toEqual([
        404,
        { error: "not found" },
      ]);
    }
  });
});

describe("POST /acceptance/agents", () => {
  it("makes the agent at auth with S(api, acceptance) and answers 201 {name, token}", async () => {
    const w = fakeWorld();
    const r = await call(w, "POST", "/acceptance/agents", {
      auth: ADMIN_AUTH,
      body: { name: "acc-w-1" },
    });
    expect(r.status).toBe(201);
    expect(Object.keys(r.body ?? {}).sort()).toEqual(["name", "token"]);
    expect(r.body).toMatchObject({ name: "acc-w-1" });
    const [sent] = w.sent;
    expect(w.sent).toHaveLength(1);
    expect(sent?.path).toBe("/service/acceptance/agents");
    expect(sent?.body).toEqual({ name: "acc-w-1" });
    if (sent === undefined) throw new Error("no call");
    expect(await claimAt(sent, "auth")).toEqual({
      iss: "api",
      purpose: "acceptance",
      acting: "anonymous",
    });
  });

  it("answers 409 for a taken name", async () => {
    const w = fakeWorld();
    const r = await call(w, "POST", "/acceptance/agents", {
      auth: ADMIN_AUTH,
      body: { name: TAKEN_AGENT },
    });
    expect([r.status, r.body]).toEqual([409, { error: "agent exists" }]);
  });

  it("answers 400 invalid name for a missing, empty, non-string, spaced or reserved name, calling no one", async () => {
    const w = fakeWorld();
    for (const body of [{}, { name: "" }, { name: 7 }, { name: "has space" }]) {
      const r = await call(w, "POST", "/acceptance/agents", {
        auth: ADMIN_AUTH,
        body,
      });
      expect([r.status, r.body], JSON.stringify(body)).toEqual([
        400,
        { error: "invalid name" },
      ]);
    }
    const reserved = await call(w, "POST", "/acceptance/agents", {
      auth: ADMIN_AUTH,
      body: { name: "api" },
    });
    expect([reserved.status, reserved.body]).toEqual([
      400,
      { error: 'invalid name: "api" is reserved' },
    ]);
    const notJson = await call(w, "POST", "/acceptance/agents", {
      auth: ADMIN_AUTH,
      raw: "{",
    });
    expect(notJson.status).toBe(400);
    expect(w.subrequests()).toBe(0);
  });
});

describe("POST /acceptance/repos", () => {
  it("resolves the names in one directory read, creates the repository, grants in one call, and answers {url}", async () => {
    const w = fakeWorld();
    const r = await call(w, "POST", "/acceptance/repos", {
      auth: ADMIN_AUTH,
      body: { name: "acc-pin", writers: ["w"], readers: ["R", "W"] },
    });
    expect([r.status, r.body]).toEqual([
      201,
      { url: ORIGIN + "/acceptance/acc-pin.git" },
    ]);
    expect(w.sent.map((s) => [s.to, s.name, s.method, s.path])).toEqual([
      [
        "directory",
        "",
        "QUERY",
        expect.stringContaining("FROM json_each(?) p"),
      ],
      ["repo-service", "", "POST", "/repos"],
      ["tenant", "t1", "POST", "/reach/access/" + String(NEW_REPO_ID)],
    ]);
    const [, create, grant] = w.sent;
    if (create === undefined || grant === undefined) throw new Error("calls");
    expect(create.body).toEqual({
      owner: { id: 1 },
      name: "acc-pin",
      visibility: "private",
    });
    // A name in both lists is a writer.
    expect(grant.body).toEqual({
      grants: [
        { id: WRITER_ID, role: "write" },
        { id: READER_ID, role: "read" },
      ],
    });
    for (const s of [create, grant])
      expect(await claimAt(s, "repo")).toEqual({
        iss: "api",
        purpose: "acceptance",
        acting: "anonymous",
      });
  });

  it("tries the grants once more when the first fails, and answers 201", async () => {
    const w = fakeWorld({ grantFailures: 1 });
    const r = await call(w, "POST", "/acceptance/repos", {
      auth: ADMIN_AUTH,
      body: { name: "acc-retry", writers: ["w"], readers: [] },
    });
    expect([r.status, r.body]).toEqual([
      201,
      { url: ORIGIN + "/acceptance/acc-retry.git" },
    ]);
    expect(w.sent.filter((s) => s.to === "tenant")).toHaveLength(2);
    expect(w.subrequests()).toBeLessThanOrEqual(4);
  });

  it("never answers 2xx when the grants fail twice: 502, the repository named", async () => {
    const w = fakeWorld({ grantFailures: 2 });
    const r = await call(w, "POST", "/acceptance/repos", {
      auth: ADMIN_AUTH,
      body: { name: "acc-ungranted", writers: ["w"], readers: [] },
    });
    expect(r.status).toBe(502);
    expect(JSON.stringify(r.body)).toContain("acc-ungranted");
    expect(w.sent.filter((s) => s.to === "tenant")).toHaveLength(2);
    expect(w.subrequests()).toBeLessThanOrEqual(4);
  });

  it("makes a repository with no writers or readers in one call", async () => {
    const w = fakeWorld();
    const r = await call(w, "POST", "/acceptance/repos", {
      auth: ADMIN_AUTH,
      body: { name: "acc-empty" },
    });
    expect(r.status).toBe(201);
    expect(w.sent.map((s) => s.to)).toEqual(["repo-service"]);
  });

  it("refuses unknown writers or readers with 422 naming them, before anything is made", async () => {
    const w = fakeWorld();
    const r = await call(w, "POST", "/acceptance/repos", {
      auth: ADMIN_AUTH,
      // scout is mona's agent, not the acceptance org's: unknown here.
      body: { name: "acc-x", writers: ["w", "ghost"], readers: ["scout"] },
    });
    expect([r.status, r.body]).toEqual([
      422,
      { error: "no such agents: ghost, scout" },
    ]);
    expect(w.writes()).toEqual([]);
    expect(w.sent.map((s) => s.to)).toEqual(["directory"]);
  });

  it("refuses more than 100 writers and readers with 422, reading nothing", async () => {
    const w = fakeWorld();
    const many = Array.from({ length: 101 }, (_, i) => "a" + String(i));
    const r = await call(w, "POST", "/acceptance/repos", {
      auth: ADMIN_AUTH,
      body: { name: "acc-many", writers: many },
    });
    expect(r.status).toBe(422);
    expect(w.subrequests()).toBe(0);
  });

  it("answers 409 repo exists for a taken name and for one a deleted repository holds", async () => {
    const w = fakeWorld();
    for (const name of ["taken", "deleted"]) {
      const r = await call(w, "POST", "/acceptance/repos", {
        auth: ADMIN_AUTH,
        body: { name, writers: ["w"] },
      });
      expect([r.status, r.body], name).toEqual([409, { error: "repo exists" }]);
    }
    expect(w.sent.some((s) => s.to === "tenant")).toBe(false);
  });

  it("answers 400 for a bad name or lists, calling no one", async () => {
    const w = fakeWorld();
    for (const body of [
      {},
      { name: "bad name" },
      { name: 3 },
      { name: "x.git" },
      { name: ".x" },
    ]) {
      const r = await call(w, "POST", "/acceptance/repos", {
        auth: ADMIN_AUTH,
        body,
      });
      expect([r.status, r.body], JSON.stringify(body)).toEqual([
        400,
        { error: "invalid name" },
      ]);
    }
    for (const body of [
      { name: "acc-lists", writers: "x" },
      { name: "acc-lists", readers: [1] },
    ]) {
      const r = await call(w, "POST", "/acceptance/repos", {
        auth: ADMIN_AUTH,
        body,
      });
      expect([r.status, r.body]).toEqual([
        400,
        { error: "writers and readers must be lists of names" },
      ]);
    }
    expect(w.subrequests()).toBe(0);
  });
});

describe("GET /acceptance/repos/<name>/log", () => {
  it("answers every update oldest first, each with its agent's bare name", async () => {
    const w = fakeWorld({
      log: [
        update(1, WRITER_ID),
        update(2, READER_ID),
        update(3, SCOUT_ID),
        update(4, 101),
        update(5, null),
      ],
    });
    const r = await call(w, "GET", "/acceptance/repos/pin/log", {
      auth: ADMIN_AUTH,
    });
    expect(r.status).toBe(200);
    expect(r.body).toEqual([
      {
        agent: "w",
        ref: "refs/heads/main",
        old: "0".repeat(40),
        new: update(1, null).new,
      },
      {
        agent: "r",
        ref: "refs/heads/main",
        old: update(1, null).new,
        new: update(2, null).new,
      },
      {
        agent: "mona/scout",
        ref: "refs/heads/main",
        old: update(2, null).new,
        new: update(3, null).new,
      },
      {
        agent: "mona",
        ref: "refs/heads/main",
        old: update(3, null).new,
        new: update(4, null).new,
      },
      {
        agent: "",
        ref: "refs/heads/main",
        old: update(4, null).new,
        new: update(5, null).new,
      },
    ]);
    expect(w.sent.map((s) => [s.to, s.name, s.method, s.path])).toEqual([
      ["directory", "", "QUERY", expect.stringContaining("repo_redirects")],
      ["repo", "r501", "GET", "/log?after=0&limit=1000"],
      ["directory", "", "BATCH", "2"],
    ]);
    const log = w.sent[1];
    if (log === undefined) throw new Error("no log call");
    expect(await claimAt(log, "repo")).toEqual({
      iss: "api",
      purpose: "acceptance",
      acting: "anonymous",
    });
  });

  it("answers [] for a repository with no updates", async () => {
    const w = fakeWorld();
    const r = await call(w, "GET", "/acceptance/repos/pin/log", {
      auth: ADMIN_AUTH,
    });
    expect([r.status, r.body]).toEqual([200, []]);
  });

  it("reads a long log in pages of 1,000, from where the last page ended", async () => {
    const w = fakeWorld({
      log: Array.from({ length: 2500 }, (_, i) => update(i + 1, WRITER_ID)),
    });
    const r = await call(w, "GET", "/acceptance/repos/pin/log", {
      auth: ADMIN_AUTH,
    });
    expect(r.status).toBe(200);
    expect(Array.isArray(r.body) ? r.body.length : -1).toBe(2500);
    expect(w.sent.filter((s) => s.to === "repo").map((s) => s.path)).toEqual([
      "/log?after=0&limit=1000",
      "/log?after=1000&limit=1000",
      "/log?after=2000&limit=1000",
    ]);
  });

  it("refuses a log longer than it reads in one request whole, never cut short", async () => {
    const w = fakeWorld({
      log: Array.from({ length: 5001 }, (_, i) => update(i + 1, WRITER_ID)),
    });
    const r = await call(w, "GET", "/acceptance/repos/pin/log", {
      auth: ADMIN_AUTH,
    });
    expect(r.status).toBe(500);
    expect(w.sent.filter((s) => s.to === "repo")).toHaveLength(5);
  });

  it("answers 404 not found for an unknown repository", async () => {
    const w = fakeWorld();
    const r = await call(w, "GET", "/acceptance/repos/none/log", {
      auth: ADMIN_AUTH,
    });
    expect([r.status, r.body]).toEqual([404, { error: "not found" }]);
    expect(w.sent.map((s) => s.to)).toEqual(["directory"]);
  });
});
