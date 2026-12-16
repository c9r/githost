// REST v3's runner registration through api (src/rest/runners-ops.ts): auth's runner routes at the
// owner on the caller's seal, then the runner's queue constructed, sized or revoked on the same
// seal; main's shapes back, the credential once.
import { describe, expect, it } from "vitest";
import { fakeWorld, type Answer, type Sent } from "./fakes.ts";
import { call } from "./http.ts";

const ID = "0123456789abcdef";
const VIEW = {
  id: ID,
  name: "box",
  kind: "local",
  capacity: 4,
  createdAt: 0,
  createdBy: 102,
  lastUsedAt: null,
  revokedAt: null,
};

/** auth's runner routes at an owner, answering VIEW. */
function account(s: Sent): Answer | undefined {
  if (s.path === "/runners" && s.method === "POST")
    return { status: 201, body: { runner: VIEW, token: "ghn_secret" } };
  if (s.path === "/runners" && s.method === "GET")
    return {
      status: 200,
      body: { runners: [VIEW, { ...VIEW, id: "f".repeat(16), revokedAt: 5 }] },
    };
  if (s.path === "/runners/" + ID && s.method === "GET")
    return { status: 200, body: VIEW };
  if (s.path === "/runners/" + ID + "/capacity")
    return { status: 200, body: { ...VIEW, capacity: 2 } };
  if (s.path === "/runners/" + ID && s.method === "DELETE")
    return { status: 204, body: null };
  return undefined;
}

function queue(s: Sent): Answer | undefined {
  if (s.path === "/" && s.method === "POST") return { status: 201, body: {} };
  if (s.path === "/" && s.method === "GET")
    return {
      status: 200,
      body: {
        runner: { runnerId: ID, ownerId: 102, seenAt: 1000, diskFree: 9 },
        sessions: [],
        folders: [],
        jobs: [],
        openJobs: 0,
        jobsPrunedBefore: null,
      },
    };
  if (s.path === "/capacity" || s.path === "/revoke")
    return { status: 200, body: {} };
  return undefined;
}

const world = () => fakeWorld({ account, runnerQueue: queue });
const outside = (w: ReturnType<typeof world>) =>
  w.sent
    .filter((s) => s.to === "account" || s.to === "runner-queue")
    .filter((s) => s.path !== "/rate/charge")
    .map((s) => [s.to, s.method, s.path]);

describe("REST v3 runners", () => {
  it("registers a runner, answering its credential once, and constructs its queue", async () => {
    const w = world();
    const r = await call(w, "POST", "/api/v3/user/runners", {
      auth: "Bearer " + w.accounts.person.token,
      body: { name: " box ", capacity: 4 },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body).toMatchObject({ id: ID, name: "box", token: "ghn_secret" });
    expect(outside(w)).toEqual([
      ["account", "POST", "/runners"],
      ["runner-queue", "POST", "/"],
    ]);
    const sent = w.sent.find(
      (s) => s.to === "account" && s.path === "/runners",
    );
    expect(sent?.body).toEqual({ name: "box", kind: "local", capacity: 4 });
    expect(w.sent.find((s) => s.to === "runner-queue")?.name).toBe("r" + ID);
  });

  it("lists the live runners, shows one with its queue's view, sizes and removes it on both", async () => {
    const w = world();
    const auth = "Bearer " + w.accounts.person.token;
    const list = await call(w, "GET", "/api/v3/user/runners", { auth });
    expect(list.body).toMatchObject({ total_count: 1, runners: [{ id: ID }] });
    const one = await call(w, "GET", "/api/v3/user/runners/" + ID, { auth });
    expect(one.status).toBe(200);
    expect(one.body).toMatchObject({ id: ID, disk_free: 9, jobs: [] });
    const n = w.sent.length;
    const sized = await call(w, "PATCH", "/api/v3/user/runners/" + ID, {
      auth,
      body: { capacity: 2 },
    });
    expect(sized.body).toMatchObject({ capacity: 2 });
    const gone = await call(w, "DELETE", "/api/v3/user/runners/" + ID, {
      auth,
    });
    expect(gone.status).toBe(204);
    expect(
      w.sent
        .slice(n)
        .filter((s) => s.to === "account" || s.to === "runner-queue")
        .filter((s) => s.path !== "/rate/charge")
        .map((s) => [s.to, s.method, s.path]),
    ).toEqual([
      ["account", "PUT", "/runners/" + ID + "/capacity"],
      ["runner-queue", "PUT", "/capacity"],
      ["account", "DELETE", "/runners/" + ID],
      ["runner-queue", "POST", "/revoke"],
    ]);
  });

  it("refuses the anonymous, a malformed id and a missing org before auth", async () => {
    const w = world();
    expect((await call(w, "GET", "/api/v3/user/runners")).status).toBe(401);
    const auth = "Bearer " + w.accounts.person.token;
    expect(
      (await call(w, "GET", "/api/v3/user/runners/nope", { auth })).status,
    ).toBe(404);
    expect(
      (await call(w, "GET", "/api/v3/orgs/nobody/runners", { auth })).status,
    ).toBe(404);
    expect(outside(w)).toEqual([]);
    const org = await call(w, "GET", "/api/v3/orgs/acceptance/runners", {
      auth,
    });
    expect(org.status).toBe(200);
    expect(w.sent.find((s) => s.path === "/runners")?.name).toContain("1");
  });
});
