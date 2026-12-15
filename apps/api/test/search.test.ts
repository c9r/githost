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
});
