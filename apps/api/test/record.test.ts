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

  it("reads a project's issue schema and value counts from the Repo, GET only", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    const schema = await call(w, "GET", PIN + "/issues/schema", { auth });
    expect(schema.status).toBe(200);
    expect(schema.body).toMatchObject({ source: "issues/schema.yaml" });
    const counts = await call(w, "GET", PIN + "/issues/counts?project=/web/", {
      auth,
    });
    expect(counts.status).toBe(200);
    expect(counts.body).toMatchObject({ project: "web", issues: 1 });
    const none = await call(w, "GET", PIN + "/issues/schema?project=nowhere", {
      auth,
    });
    expect(none.status).toBe(404);
    expect(
      w.sent
        .filter((s) => s.to === "repo" && s.path.startsWith("/record"))
        .map((s) => s.path),
    ).toEqual([
      "/record/schema?project=",
      "/record/counts?project=web",
      "/record/schema?project=nowhere",
    ]);
    const post = await call(w, "POST", PIN + "/issues/counts", {
      auth,
      body: {},
    });
    expect(post.status).toBe(405);
  });

  it("lists projects, or reads one project's page without the root's branches", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    const list = await call(w, "GET", PIN + "/projects?under=/&after=a", {
      auth,
    });
    expect(list.status).toBe(200);
    expect(list.body).toMatchObject({
      projects: [
        { path: "", below: 1, last: { author: { name: "Mona" } } },
        { path: "web", status_line: "Shipping the header.", below: 0 },
      ],
      next: "web",
      truncated: false,
      pending: false,
    });
    const page = await call(w, "GET", PIN + "/projects?path=/web/", { auth });
    expect(page.status).toBe(200);
    expect(page.body).toMatchObject({
      pending: false,
      page: ORIGIN + "/acceptance/pin/record?project=web",
    });
    expect((page.body as Record<string, unknown>)["branches"]).toBeUndefined();
    expect(
      w.sent
        .filter((s) => s.to === "repo" && s.path.startsWith("/record"))
        .map((s) => s.path),
    ).toEqual(["/record/projects?after=a", "/record?project=web"]);
  });

  it("changes a board's columns through the Repo, at main's paths (A-540, A-541)", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    await call(w, "POST", PIN + "/board/columns?project=web", {
      auth,
      body: { value: "review", before: "done" },
    });
    await call(w, "PATCH", PIN + "/record/board/columns/in%20review", {
      auth,
      body: { value: "checking", color: "blue", limit: null },
    });
    await call(w, "DELETE", PIN + "/board/columns/todo", { auth });
    const anonymous = await call(w, "DELETE", PIN + "/board/columns/todo");
    expect(anonymous.status).toBe(401);
    expect(
      w.sent
        .filter((s) => s.to === "repo" && s.path.includes("/board/columns"))
        .map((s) => [s.method, s.path, s.body]),
    ).toEqual([
      [
        "POST",
        "/record/board/columns?project=web",
        { value: "review", before: "done" },
      ],
      [
        "PATCH",
        "/record/board/columns?project=",
        { from: "in review", to: "checking", color: "blue", limit: null },
      ],
      ["DELETE", "/record/board/columns?project=&value=todo", null],
    ]);
  });
});
