// POST and DELETE /repos/:owner/:repo/pulls/:number/requested_reviewers through api: logins become
// account ids in the same directory batch as the repository, and the Repo is asked once.
import { describe, expect, it } from "vitest";
import { API_ROUTES } from "../src/routes.ts";
import { fakeWorld } from "./fakes.ts";
import { call } from "./http.ts";

const PATH = "/api/v3/repos/acceptance/pin/pulls/5/requested_reviewers";
const bound = (method: string): number =>
  API_ROUTES.find(
    (r) =>
      r.method === method &&
      r.path === "/api/v3/repos/:owner/:repo/pulls/:number/requested_reviewers",
  )?.subrequests ?? 0;

describe("POST|DELETE /repos/:owner/:repo/pulls/:number/requested_reviewers", () => {
  for (const method of ["POST", "DELETE"] as const)
    it(method + " asks the Repo with the reviewers' account ids", async () => {
      const w = fakeWorld();
      await call(w, method, PATH, {
        auth: "Bearer " + w.accounts.person.token,
        body: { reviewers: ["mona", "mona/scout"] },
      });
      const asked = w.sent.filter(
        (s) => s.to === "repo" && s.path === "/pulls/5/requested_reviewers",
      );
      expect(asked.map((s) => [s.method, s.body])).toEqual([
        [method, { reviewers: [101, 2 ** 40 + 1025] }],
      ]);
      expect(w.sent.length).toBeLessThanOrEqual(bound(method));
    });

  it("names team_reviewers through the org's Tenant on the caller's seal, slug or org/slug", async () => {
    const w = fakeWorld({ orgReads: true });
    const r = await call(w, "POST", PATH, {
      auth: "Bearer " + w.accounts.person.token,
      body: { team_reviewers: ["core", "acceptance/core"] },
    });
    // The fake Repo answers no pull here; what api sent is the contract.
    expect(r.status).not.toBe(422);
    const which = w.sent.filter(
      (s) => s.to === "tenant" && s.path === "/reach/teams/which",
    );
    expect(which.map((s) => s.body)).toEqual([{ slugs: ["core"] }]);
    const asked = w.sent.filter(
      (s) => s.to === "repo" && s.path === "/pulls/5/requested_reviewers",
    );
    expect(asked.map((s) => s.body)).toEqual([{ teams: [7] }]);
    expect(w.sent.length).toBeLessThanOrEqual(bound("POST"));
  });

  it("refuses a team the org hasn't 422, before the Repo", async () => {
    const w = fakeWorld({ orgReads: true });
    const r = await call(w, "POST", PATH, {
      auth: "Bearer " + w.accounts.person.token,
      body: { team_reviewers: ["no-such-team"] },
    });
    expect(r.status).toBe(422);
    expect(
      w.sent.filter(
        (s) => s.to === "repo" && s.path === "/pulls/5/requested_reviewers",
      ),
    ).toEqual([]);
  });

  it("refuses a login no one has 422, before the Repo", async () => {
    const w = fakeWorld();
    const r = await call(w, "POST", PATH, {
      auth: "Bearer " + w.accounts.person.token,
      body: { reviewers: ["nobody-here"] },
    });
    expect(r.status).toBe(422);
    expect(w.sent.filter((s) => s.to === "repo")).toEqual([]);
  });

  it("refuses the anonymous 401", async () => {
    const w = fakeWorld();
    const r = await call(w, "POST", PATH, { body: { reviewers: ["mona"] } });
    expect(r.status).toBe(401);
  });
});
