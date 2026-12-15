// The record page through api: the routing under /api/repos, the caller's seal on the Repo call, the
// project and brief parameters, and rest's shape. What the page holds is the Repo object's
// (repo/test/record.test.ts) and its shape @githost/rest's.
import { describe, expect, it } from "vitest";
import { fakeWorld } from "./fakes.ts";
import { ORIGIN, call } from "./http.ts";

const PIN = "/api/repos/acceptance/pin";

describe("the record page", () => {
  it("reads the Repo's page on the caller's seal, in rest's shape", async () => {
    const w = fakeWorld();
    const r = await call(w, "GET", PIN + "/record", {
      auth: "Bearer " + w.accounts.person.token,
    });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      pending: false,
      branches: [{ name: "refs/heads/wrap", ahead_capped: false }],
      branches_total: 2,
      branches_truncated: true,
      activity: [{ sha: "a".repeat(40), author: { name: "Mona" } }],
      page: ORIGIN + "/acceptance/pin/record",
    });
    const [read] = w.sent.filter((s) => s.to === "repo" && s.path !== "/");
    expect([read?.method, read?.path]).toEqual(["GET", "/record"]);
    expect(read?.authorization).toMatch(/^Bearer \S+$/);
  });

  it("passes a project, keeps the top when brief, and refuses a write", async () => {
    const w = fakeWorld();
    const r = await call(w, "GET", PIN + "/record?project=/web/&brief=true");
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ brief: true, projects: [] });
    expect((r.body as Record<string, unknown>)["branches"]).toBeUndefined();
    expect(w.sent.filter((s) => s.to === "repo").map((s) => s.path)).toContain(
      "/record?project=web",
    );
    const post = await call(w, "POST", PIN + "/record", {
      auth: "Bearer " + w.accounts.person.token,
      body: {},
    });
    expect(post.status).toBe(405);
  });
});
