// A repository's path watches through api (rest/watches-ops.ts): 401 before any Domain, 422 for a
// definition without paths, and each method fronting the Repo's /watches route.
import { describe, expect, it } from "vitest";
import { API_ROUTES } from "../src/routes.ts";
import { fakeWorld } from "./fakes.ts";
import { call } from "./http.ts";

const BASE = "/api/v3/repos/acceptance/pin/watches";

describe("GET|PUT|DELETE /repos/:owner/:repo/watches[/:id]", () => {
  it("refuses the anonymous 401 before any Domain", async () => {
    for (const [method, path] of [
      ["GET", BASE],
      ["GET", BASE + "/docs"],
      ["PUT", BASE + "/docs"],
      ["DELETE", BASE + "/docs"],
    ] as const) {
      const w = fakeWorld();
      const r = await call(w, method, path, {
        ...(method === "PUT" ? { body: { paths: ["docs/**"] } } : {}),
      });
      expect([method, path, r.status]).toEqual([method, path, 401]);
      expect(w.sent.filter((s) => s.to === "repo")).toEqual([]);
    }
  });

  it("answers 422 for a watch without paths, before the Repo", async () => {
    const w = fakeWorld();
    const r = await call(w, "PUT", BASE + "/docs", {
      auth: "Bearer " + w.accounts.person.token,
      body: { ref: "main" },
    });
    expect(r.status).toBe(422);
    expect(
      w.sent.filter((s) => s.to === "repo" && s.path.includes("watches")),
    ).toEqual([]);
  });

  it("answers 422 for two things at once, or a short sha, before the Repo", async () => {
    const w = fakeWorld();
    for (const body of [
      { issue: 1, run: 2, why: "x" },
      { commit: "abc1234", why: "x" },
    ]) {
      const r = await call(w, "PUT", BASE + "/fix", {
        auth: "Bearer " + w.accounts.person.token,
        body,
      });
      expect(r.status).toBe(422);
    }
    expect(
      w.sent.filter((s) => s.to === "repo" && s.path.includes("watches")),
    ).toEqual([]);
  });

  it("answers 405 for a write to the list", async () => {
    const w = fakeWorld();
    const r = await call(w, "POST", BASE, {
      auth: "Bearer " + w.accounts.person.token,
      body: { paths: ["docs/**"] },
    });
    expect(r.status).toBe(405);
  });
});

const OVERLAPS = "/api/v3/repos/acceptance/pin/overlaps";
const SCOUT = 2 ** 40 + 1025;

describe("GET /repos/:owner/:repo/overlaps", () => {
  it("answers 422 without ref or path, before any Domain", async () => {
    const w = fakeWorld();
    const r = await call(w, "GET", OVERLAPS, {
      auth: "Bearer " + w.accounts.person.token,
    });
    expect(r.status).toBe(422);
    expect(w.sent.filter((s) => s.to === "repo")).toEqual([]);
  });

  it("shapes the Repo's rows as docs/api/overlaps.md gives them, and says when there were more", async () => {
    const w = fakeWorld({
      repo: (s) =>
        s.method === "GET" && s.path.startsWith("/overlaps")
          ? {
              status: 200,
              body: {
                hits: [
                  {
                    path: "src/geo.ts",
                    ref: "refs/heads/fix/geo",
                    pull: 11,
                    agentId: SCOUT,
                    ownerId: 101,
                    pushedAt: Date.UTC(2026, 11, 12, 10, 4),
                  },
                  {
                    path: "src/geo.ts",
                    ref: "refs/pull/7/head",
                    pull: null,
                    agentId: 102,
                    ownerId: null,
                    pushedAt: Date.UTC(2026, 11, 12, 9, 0),
                  },
                ],
                more: false,
              },
            }
          : undefined,
    });
    const r = await call(w, "GET", OVERLAPS + "?ref=fix/x&per_page=1", {
      auth: "Bearer " + w.accounts.person.token,
    });
    expect(r.status).toBe(200);
    expect(r.headers.get("x-githost-truncated")).toBe("true");
    const asked = w.sent.find(
      (s) => s.to === "repo" && s.path.startsWith("/overlaps"),
    );
    expect(asked?.path).toBe("/overlaps?ref=fix%2Fx");
    const rows = r.body as Record<string, unknown>[];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      path: "src/geo.ts",
      ref: "refs/heads/fix/geo",
      branch: "fix/geo",
      pull_request: { number: 11 },
      agent: { type: "Bot" },
      on_behalf_of: { login: "mona" },
      pushed_at: "2026-12-12T10:04:00Z",
    });
    expect(
      String(Reflect.get(Object(rows[0]?.["pull_request"]), "url")),
    ).toMatch(/\/api\/v3\/repos\/acceptance\/pin\/pulls\/11$/);
    expect(w.sent.length).toBeLessThanOrEqual(
      API_ROUTES.find(
        (x) =>
          x.method === "GET" &&
          x.path === "/api/v3/repos/:owner/:repo/overlaps",
      )?.subrequests ?? 0,
    );
  });
});
