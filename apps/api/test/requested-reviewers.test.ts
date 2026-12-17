// POST and DELETE /repos/:owner/:repo/pulls/:number/requested_reviewers through api: logins become
// account ids in the same directory batch as the repository, and the Repo is asked once.
import { describe, expect, it } from "vitest";
import { COLLAB_FIXTURES } from "../../repo/test/fixtures/collab.ts";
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

describe("GET /repos/:owner/:repo/pulls/:number: requested_teams", () => {
  const stored = COLLAB_FIXTURES.anAgentOpensAPull.answer;
  const pull = {
    ...stored,
    repoId: 501,
    head: { ...stored.head, repoId: 501 },
    base: { ...stored.base, repoId: 501 },
    issue: { ...stored.issue, repoId: 501 },
    requestedTeams: [7],
  };
  const world = () =>
    fakeWorld({
      orgReads: true,
      repo: (s) =>
        s.method === "GET" && s.path === "/pulls/5"
          ? { status: 200, body: pull }
          : undefined,
    });
  const GET = "/api/v3/repos/acceptance/pin/pulls/5";
  const bound = (): number =>
    API_ROUTES.find(
      (r) =>
        r.method === "GET" &&
        r.path === "/api/v3/repos/:owner/:repo/pulls/:number",
    )?.subrequests ?? 0;

  it("names them for a reader the org's Tenant shows them to, in one call by id", async () => {
    const w = world();
    const r = await call(w, "GET", GET, {
      auth: "Bearer " + w.accounts.person.token,
    });
    expect(r.status).toBe(200);
    expect(
      w.sent
        .filter((s) => s.to === "tenant" && s.path === "/reach/teams/which")
        .map((s) => s.body),
    ).toEqual([{ ids: [7] }]);
    expect(
      (r.body as { requested_teams: { slug: string }[] }).requested_teams.map(
        (t) => t.slug,
      ),
    ).toEqual(["core"]);
    expect(w.sent.length).toBeLessThanOrEqual(bound());
  });

  it("asks nothing for an anonymous reader, and names no team", async () => {
    const w = world();
    const r = await call(w, "GET", GET);
    expect(
      w.sent.filter(
        (s) => s.to === "tenant" && s.path === "/reach/teams/which",
      ),
    ).toEqual([]);
    if (r.status === 200)
      expect(
        (r.body as { requested_teams: unknown[] }).requested_teams,
      ).toEqual([]);
  });
});
