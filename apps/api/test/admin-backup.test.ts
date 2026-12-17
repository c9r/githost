// The scheduled backup for a site administrator (src/admin/admin-backup.ts): GET and POST
// /api/admin/backup ask the engine's EngineService /backup on S(api, backup) acting for them, after
// auth confirms they're one; anyone else is refused before the engine is asked, so a report's names
// reach only an administrator.
import { describe, expect, it } from "vitest";
import { claimAt, fakeWorld, type Sent } from "./fakes.ts";
import { call } from "./http.ts";

const BACKUP = "/api/admin/backup";
const STATUS = {
  running: false,
  last: {
    startedAt: 1,
    sha: "0123456789ab",
    ended: { at: 2, ok: false, why: "exited 1" },
  },
  report: {
    at: 2,
    sha: "0123456789ab",
    accounts: 3,
    done: ["acme/pin"],
    failed: [{ what: "acme/big", error: "a 404" }],
    uploaded: null,
    stopped: null,
    readback: null,
  },
};

describe("the scheduled backup for a site administrator (/api/admin/backup)", () => {
  it("reads the latest run and its report from the engine, on S(api, backup) for them", async () => {
    const asked: Sent[] = [];
    const w = fakeWorld({
      engine: (s) => {
        asked.push(s);
        return { status: 200, body: STATUS };
      },
    });
    const r = await call(w, "GET", BACKUP, {
      auth: "Bearer " + w.accounts.admin.token,
    });
    expect([r.status, r.body]).toEqual([200, STATUS]);
    expect(asked.map((s) => [s.method, s.path])).toEqual([["GET", "/backup"]]);
    const to = asked[0];
    if (to === undefined) throw new Error("no call");
    expect(await claimAt(to, "engine")).toEqual({
      iss: "api",
      purpose: "backup",
      acting: "for",
    });
    expect(w.sent.map((s) => [s.to, s.path])).toEqual([
      ["auth", "/service/credentials/verify"],
      ["auth", "/service/site-admin"],
      ["engine", "/backup"],
    ]);
  });

  it("starts a run, passing force on, and answers the engine's refusal as it said it", async () => {
    const paths: string[] = [];
    const w = fakeWorld({
      engine: (s) => {
        paths.push(s.path);
        return {
          status: 200,
          body: { started: false, why: "a backup is running" },
        };
      },
    });
    const auth = "Bearer " + w.accounts.admin.token;
    const forced = await call(w, "POST", BACKUP + "?force=1", { auth });
    expect([forced.status, forced.body]).toEqual([
      200,
      { started: false, why: "a backup is running" },
    ]);
    await call(w, "POST", BACKUP, { auth });
    expect(paths).toEqual(["/backup/run?force=1", "/backup/run"]);
    expect(
      (await call(w, "POST", BACKUP + "?force=yes", { auth })).status,
    ).toBe(400);
    expect(paths).toHaveLength(2);
  });

  it("refuses anyone not a site administrator before asking the engine", async () => {
    const w = fakeWorld({
      engine: () => ({ status: 200, body: STATUS }),
    });
    for (const method of ["GET", "POST"] as const) {
      const person = await call(w, method, BACKUP, {
        auth: "Bearer " + w.accounts.person.token,
      });
      expect([method, person.status]).toEqual([method, 403]);
      for (const who of ["agent", "connector"] as const) {
        const r = await call(w, method, BACKUP, {
          auth: "Bearer " + w.accounts[who].token,
        });
        expect([method, who, r.status]).toEqual([method, who, 403]);
      }
      expect((await call(w, method, BACKUP)).status).toBe(401);
    }
    expect(w.sent.some((s) => s.to === "engine")).toBe(false);
  });

  it("answers the engine's error as itself", async () => {
    const w = fakeWorld({
      engine: () => ({ status: 503, body: { message: "engine away" } }),
    });
    const r = await call(w, "GET", BACKUP, {
      auth: "Bearer " + w.accounts.admin.token,
    });
    expect(r.status).toBe(503);
  });
});

describe("the instance's line for a site administrator (/api/admin/instance)", () => {
  const INSTANCE = {
    version: "17f0fb9baddb",
    deployed_at: 1_797_500_000_000,
    backup: { at: 1_797_503_000_000, repositories: 79, of: 80, failed: 1 },
    backup_running: false,
    deploy: null,
  };

  it("reads it from the engine in one call, on S(api, backup) for them", async () => {
    const asked: Sent[] = [];
    const w = fakeWorld({
      engine: (s) => {
        asked.push(s);
        return { status: 200, body: INSTANCE };
      },
    });
    const r = await call(w, "GET", "/api/admin/instance", {
      auth: "Bearer " + w.accounts.admin.token,
    });
    expect([r.status, r.body]).toEqual([200, INSTANCE]);
    expect(w.sent.map((s) => [s.to, s.path])).toEqual([
      ["auth", "/service/credentials/verify"],
      ["auth", "/service/site-admin"],
      ["engine", "/instance"],
    ]);
    const to = asked[0];
    if (to === undefined) throw new Error("no call");
    expect(await claimAt(to, "engine")).toEqual({
      iss: "api",
      purpose: "backup",
      acting: "for",
    });
  });

  it("passes a deploy's record on as it came, and refuses one without a stated length under 4 KB", async () => {
    const asked: Sent[] = [];
    const w = fakeWorld({
      engine: (s) => {
        asked.push(s);
        return {
          status: 201,
          body: { version: "17f0fb9baddb", outcome: "held", why: null, at: 5 },
        };
      },
    });
    const auth = "Bearer " + w.accounts.admin.token;
    const record = JSON.stringify({
      version: "17f0fb9baddb",
      outcome: "held",
      why: null,
    });
    const r = await call(w, "POST", "/api/admin/instance/deploy", {
      auth,
      raw: record,
      headers: { "content-length": String(record.length) },
    });
    expect(r.status).toBe(201);
    expect(asked.map((s) => [s.method, s.path, s.body])).toEqual([
      ["POST", "/instance/deploy", JSON.parse(record)],
    ]);
    const big = JSON.stringify({ why: "x".repeat(5000) });
    for (const headers of [
      {},
      { "content-length": String(big.length) },
    ] as const) {
      const refused = await call(w, "POST", "/api/admin/instance/deploy", {
        auth,
        raw: big,
        headers,
      });
      expect(refused.status).toBe(413);
    }
    expect(asked).toHaveLength(1);
  });

  it("refuses anyone not a site administrator before asking the engine", async () => {
    const w = fakeWorld({
      engine: () => ({ status: 200, body: INSTANCE }),
    });
    const r = await call(w, "GET", "/api/admin/instance", {
      auth: "Bearer " + w.accounts.person.token,
    });
    expect(r.status).toBe(403);
    const record = '{"version":"a","outcome":"held","why":null}';
    const d = await call(w, "POST", "/api/admin/instance/deploy", {
      auth: "Bearer " + w.accounts.agent.token,
      raw: record,
      headers: { "content-length": String(record.length) },
    });
    expect(d.status).toBe(403);
    expect(w.sent.some((s) => s.to === "engine")).toBe(false);
  });
});
