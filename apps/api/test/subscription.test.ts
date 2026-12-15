// REST v3's repository subscription through api (rest/watches-ops.ts): the caller's mute of a
// repository they read. The Inbox's half (one mute, a narrowed token's scope) is tested in repo;
// here, what api adds: 401 before any Domain, the repository read as the caller before the Inbox
// is asked, 422 for a malformed body, and the route's bound.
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

  it("reads the repository as the caller, then asks the Inbox for its mute: 404 when there's none", async () => {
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
