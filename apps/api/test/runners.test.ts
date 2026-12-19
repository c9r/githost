// REST v3's runner registration through api (src/rest/runners-ops.ts): auth's runner routes at the
// owner on the caller's seal, then the runner's queue constructed, sized or revoked on the same
// seal; main's shapes back, the credential once.
import { describe, expect, it } from "vitest";
import { fakeWorld, type Answer, type Sent } from "./fakes.ts";
import { call } from "./http.ts";

const ID = "0123456789abcdef";
/** mona/scout, in the fake directory. */
const SCOUT = 2 ** 40 + 1025;
const VIEW = {
  id: ID,
  name: "box",
  kind: "local",
  capacity: 4,
  createdAt: 0,
  createdBy: 102,
  lastUsedAt: null,
  revokedAt: null,
  revokedBy: null,
  keyFound: null,
};

/** auth's runner routes at an owner, answering VIEW. */
function account(s: Sent): Answer | undefined {
  if (s.path === "/runners" && s.method === "POST")
    return { status: 201, body: { runner: VIEW, token: "ghn_secret" } };
  if (s.path === "/runners" && s.method === "GET")
    return {
      status: 200,
      body: {
        runners: [VIEW, { ...VIEW, id: "f".repeat(16), revokedAt: 5 }],
        removed: [
          { ...VIEW, id: "e".repeat(16), revokedAt: 6000, revokedBy: "self" },
        ],
      },
    };
  if (s.path === "/runners/" + ID && s.method === "GET")
    return { status: 200, body: VIEW };
  if (s.path === "/runners/" + ID + "/capacity")
    return { status: 200, body: { ...VIEW, capacity: 2 } };
  if (s.path === "/runners/" + ID && s.method === "DELETE")
    return { status: 204, body: null };
  if (s.path.startsWith("/runners/" + ID + "/allowed"))
    return {
      status: 200,
      body: {
        createdBy: 101,
        allowed:
          s.method === "PUT"
            ? [{ allowedId: SCOUT, addedBy: 101, addedAt: 1000 }]
            : [],
      },
    };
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
    expect(list.body).toMatchObject({
      total_count: 1,
      runners: [{ id: ID, removed_at: null, removed_by: null }],
      removed: [
        {
          id: "e".repeat(16),
          removed_at: "1970-01-01T00:00:06Z",
          removed_by: "self",
        },
      ],
    });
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

  it("says who may start agents on a computer, and adds and removes a person or an agent by login", async () => {
    const w = world();
    const auth = "Bearer " + w.accounts.person.token;
    const base = "/api/v3/user/runners/" + ID + "/allowed";
    const list = await call(w, "GET", base, { auth });
    expect(list.body).toEqual({ registered_by: "mona", allowed: [] });
    for (const path of [base + "/mona/scout", base + "/mona%2Fscout"]) {
      const added = await call(w, "PUT", path, { auth });
      expect(added.status, path).toBe(200);
      expect(added.body).toEqual({
        registered_by: "mona",
        allowed: [
          {
            login: "mona/scout",
            added_by: "mona",
            added_at: "1970-01-01T00:00:01Z",
          },
        ],
      });
    }
    const n = w.sent.length;
    expect(
      (await call(w, "DELETE", base + "/mona/scout", { auth })).status,
    ).toBe(200);
    expect(
      w.sent
        .slice(n)
        .filter((s) => s.to === "account" && s.path !== "/rate/charge"),
    ).toMatchObject([
      {
        method: "DELETE",
        path: "/runners/" + ID + "/allowed/" + String(SCOUT),
      },
    ]);
    expect((await call(w, "PUT", base + "/nobody/here", { auth })).status).toBe(
      404,
    );
    expect((await call(w, "POST", base + "/mona", { auth })).status).toBe(405);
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
