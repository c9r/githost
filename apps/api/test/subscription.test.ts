// REST v3's repository subscription through api (rest/watches-ops.ts): watching a repository the
// caller reads, or their mute of it. The Repo's half and the Inbox's are tested in repo; here, what
// api adds: 401 before any Domain, the repository read as the caller before the Inbox is asked, 422
// for a malformed body, and the route's bound.
import { describe, expect, it } from "vitest";
import { API_ROUTES } from "../src/routes.ts";
import { fakeWorld } from "./fakes.ts";
import { call } from "./http.ts";

const PATH = "/api/v3/repos/acceptance/pin/subscription";
const bound = (method: string): number =>
  API_ROUTES.find(
    (r) =>
      r.method === method &&
      r.path === "/api/v3/repos/:owner/:repo/subscription",
  )?.subrequests ?? 0;

describe("GET|PUT|DELETE /repos/:owner/:repo/subscription", () => {
  it("refuses the anonymous 401 before any Domain", async () => {
    for (const method of ["GET", "PUT", "DELETE"] as const) {
      const w = fakeWorld();
      const r = await call(w, method, PATH, {
        ...(method === "PUT" ? { body: { ignored: true } } : {}),
      });
      expect([method, r.status]).toEqual([method, 401]);
      expect(w.sent.filter((s) => s.to === "inbox")).toEqual([]);
    }
  });

  it("watches, within the route's bound", async () => {
    const w = fakeWorld({
      // Lifting a mute answers 204 whether or not there was one.
      inbox: (s) =>
        s.method === "DELETE" ? { status: 204, body: null } : undefined,
    });
    const r = await call(w, "PUT", PATH, {
      auth: "Bearer " + w.accounts.person.token,
      body: { subscribed: true },
    });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ subscribed: true, ignored: false });
    const order = w.sent.map((s) => s.to + " " + s.method + " " + s.path);
    // The Inbox may refuse a narrowed token, so it's asked before anything is kept.
    expect(order.indexOf("repo PUT /subscription")).toBeGreaterThan(
      order.indexOf("inbox DELETE /mutes/repo/501"),
    );
    expect(w.sent.length).toBeLessThanOrEqual(bound("PUT"));
  });

  it("asks the repository as the caller, then the Inbox for its mute: 404 when they neither watch nor ignore it", async () => {
    const w = fakeWorld();
    const r = await call(w, "GET", PATH, {
      auth: "Bearer " + w.accounts.person.token,
    });
    expect(r.status).toBe(404);
    const order = w.sent.map((s) => s.to + " " + s.method + " " + s.path);
    const repoRead = order.findIndex((s) => s.startsWith("repo "));
    const inboxRead = order.indexOf("inbox GET /mutes/repo/501");
    expect(repoRead).toBeGreaterThanOrEqual(0);
    expect(inboxRead).toBeGreaterThan(repoRead);
    expect(w.sent.length).toBeLessThanOrEqual(bound("GET"));
  });

  it("refuses an ignored that isn't a boolean 422, before the Inbox", async () => {
    const w = fakeWorld();
    const r = await call(w, "PUT", PATH, {
      auth: "Bearer " + w.accounts.person.token,
      body: { ignored: "yes" },
    });
    expect(r.status).toBe(422);
    expect(w.sent.filter((s) => s.to === "inbox")).toEqual([]);
  });
});
