// GET /api/v3/search/code through the service: dispatched, the caller's claim opened, one code read a
// named repository (packages/rest/test/search.test.ts holds the search's own answers).
import { describe, expect, it } from "vitest";
import { fakeWorld } from "./fakes.ts";
import { call } from "./http.ts";

const FIVE =
  "/api/v3/search/code?q=wrap+repo:a/b+repo:a/c+repo:a/d+repo:a/e+repo:a/f";

describe("GET /api/v3/search/code", () => {
  it("reads each named repository's index once, and answers GitHub's body", async () => {
    const w = fakeWorld();
    const r = await call(w, "GET", FIVE, {
      auth: "Bearer " + w.accounts.person.token,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toEqual({
      total_count: 0,
      incomplete_results: false,
      items: [],
    });
    expect(
      w.sent.filter((s) => s.path === "/code/search").map((s) => s.body),
    ).toHaveLength(5);
    // Each repository searched is charged, as main's search did (a cold seal's verify charges).
    const costs = w.sent.flatMap((s) => {
      const b: unknown = s.body;
      if (typeof b !== "object" || b === null || !("meter" in b)) return [];
      const m: unknown = b.meter;
      return [typeof m === "object" && m !== null && "cost" in m ? m.cost : m];
    });
    expect(costs).toEqual([5]);
  });

  it("refuses a search that names no repository with a 422, making no code read", async () => {
    const w = fakeWorld();
    const r = await call(w, "GET", "/api/v3/search/code?q=wrap", {
      auth: "Bearer " + w.accounts.person.token,
    });
    expect(r.status).toBe(422);
    expect(w.sent.some((s) => s.path === "/code/search")).toBe(false);
  });

  it("searches commits the same way: one read a repository, GitHub's body", async () => {
    const w = fakeWorld();
    const r = await call(w, "GET", FIVE.replace("/code?", "/commits?"), {
      auth: "Bearer " + w.accounts.person.token,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toEqual({
      total_count: 0,
      incomplete_results: false,
      items: [],
    });
    expect(w.sent.filter((s) => s.path === "/code/searchCommits")).toHaveLength(
      5,
    );
  });

  it("serves gh's issue and repository searches: GitHub's body, one merged read each", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    for (const [path, read] of [
      ["/api/v3/search/issues?q=is:pr+wrap", "/reads/reviews"],
      ["/api/v3/search/repositories?q=pin", "/reads/search"],
    ]) {
      const r = await call(w, "GET", path ?? "", { auth });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(r.body).toEqual({
        total_count: 0,
        incomplete_results: false,
        items: [],
      });
      expect(w.sent.filter((s) => s.path.startsWith(read + "?"))).toHaveLength(
        1,
      );
    }
  });

  it("narrows an issue search by type: and parent-issue:, reading the parent's repository alone", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    const r = await call(
      w,
      "GET",
      "/api/v3/search/issues?q=" +
        encodeURIComponent("type:Bug parent-issue:acceptance/pin#1"),
      { auth },
    );
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const reads = w.sent.filter((s) => s.path.startsWith("/reads/reviews?"));
    expect(reads).toHaveLength(1);
    const params = new URL("http://x" + (reads[0]?.path ?? "")).searchParams;
    expect([
      params.get("kind"),
      params.get("parent"),
      params.get("type"),
    ]).toEqual(["issue", "1", "Bug"]);
    expect(params.get("repoId")).not.toBeNull();
    // has: and no: parent-issue, type and sub-issues go along.
    await call(
      w,
      "GET",
      "/api/v3/search/issues?q=" +
        encodeURIComponent(
          "no:parent-issue has:sub-issues no:type repo:acceptance/pin",
        ),
      { auth },
    );
    const more = new URL(
      "http://x" +
        (w.sent.filter((s) => s.path.startsWith("/reads/reviews?"))[1]?.path ??
          ""),
    ).searchParams;
    expect([
      more.get("kind"),
      more.get("hasParent"),
      more.get("subIssues"),
      more.get("typed"),
    ]).toEqual(["issue", "false", "true", "false"]);
    // Another repo: beside it matches nothing, and reads nothing.
    const other = await call(
      w,
      "GET",
      "/api/v3/search/issues?q=" +
        encodeURIComponent(
          "parent-issue:acceptance/pin#1 repo:acceptance/atlas",
        ),
      { auth },
    );
    expect(other.body).toMatchObject({ total_count: 0 });
    expect(
      w.sent.filter((s) => s.path.startsWith("/reads/reviews?")),
    ).toHaveLength(2);
  });

  it("says which permission an issue search lacked, and nothing when it lacked none", async () => {
    const w = fakeWorld({
      service: (s) =>
        s.path.startsWith("/reads/reviews?")
          ? {
              status: 200,
              body: {
                reviews: [],
                cursor: null,
                total: { count: 0, capped: false },
                withheld: ["issues"],
              },
            }
          : undefined,
    });
    const r = await call(w, "GET", "/api/v3/search/issues?q=is:issue+wrap", {
      auth: "Bearer " + w.accounts.person.token,
    });
    expect(r.body).toEqual({
      total_count: 0,
      incomplete_results: false,
      withheld: ["issues"],
      items: [],
    });
  });
});

describe("GET /api/v3/search/index/:owner/:repo", () => {
  it("tells what a readable repository's code index holds in one code read, and 404s one the caller can't read", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    const r = await call(w, "GET", "/api/v3/search/index/acceptance/atlas", {
      auth,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toEqual({
      repository: "acceptance/atlas",
      indexed: "c".repeat(40),
      updated_at: "2026-12-15T12:00:00Z",
      segments: 2,
      documents: 5,
      bytes: 150,
      stats: null,
    });
    expect(
      w.sent.filter((s) => s.path === "/code/searchIndex").map((s) => s.body),
    ).toMatchObject([
      { repo: { owner: "acceptance", name: "atlas" }, params: {} },
    ]);
    const hidden = await call(
      w,
      "GET",
      "/api/v3/search/index/acceptance/hidden",
      { auth },
    );
    expect(hidden.status).toBe(404);
  });
});
