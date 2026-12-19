// REST v3's pull requests through api: the routing, the caller's seal on the Repo call, and what
// only api adds (paging, 401 before any Domain, status codes and Location, 404 for a number that
// isn't one, 405). What each call answers is @githost/rest's, tested there.
import { describe, expect, it } from "vitest";
import { fakeWorld } from "./fakes.ts";
import { call } from "./http.ts";

const PIN = "/api/v3/repos/acceptance/pin";

describe("REST v3 pulls", () => {
  it("lists pull requests for a stranger, filters passed on to Repo", async () => {
    const w = fakeWorld();
    const r = await call(w, "GET", PIN + "/pulls?state=all&per_page=10");
    expect(r.status).toBe(200);
    expect(Array.isArray(r.body)).toBe(true);
    const [list] = w.sent.filter((s) => s.to === "repo" && s.method === "GET");
    expect(list?.path).toMatch(/^\/pulls\?/);
    expect(list?.path).toContain("state=all");
    expect(list?.authorization).toBeNull();
    expect((await call(w, "GET", PIN + "/pulls?state=merged")).status).toBe(
      422,
    );
  });

  it("reads, edits, merges, reviews, comments, replies and enqueues on the caller's seal", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    const asked: readonly (readonly [string, string, unknown, number])[] = [
      ["GET", "/pulls/5", undefined, 200],
      ["PATCH", "/pulls/5", { body: "Shorter." }, 200],
      ["PUT", "/pulls/5/merge", { merge_method: "squash" }, 200],
      [
        "PUT",
        "/pulls/5/update-branch",
        { expected_head_sha: "e".repeat(40) },
        202,
      ],
      ["POST", "/pulls/5/reviews", { event: "APPROVE" }, 200],
      ["GET", "/pulls/5/comments", undefined, 200],
      ["POST", "/pulls/5/comments", { body: "b", path: "a", line: 1 }, 201],
      ["POST", "/pulls/5/comments/7/replies", { body: "Because." }, 201],
      ["PUT", "/pulls/5/queue", {}, 201],
      ["DELETE", "/pulls/5/queue", undefined, 204],
      ["GET", "/merge-queue?branch=main", undefined, 200],
    ];
    const statuses: number[] = [];
    for (const [method, path, body] of asked) {
      const r = await call(w, method, PIN + path, {
        auth,
        ...(body === undefined ? {} : { body }),
      });
      statuses.push(r.status);
    }
    expect(statuses).toEqual(asked.map((a) => a[3]));
    const repo = w.sent.filter((s) => s.to === "repo");
    expect(repo.every((s) => s.authorization !== null)).toBe(true);
    expect(repo.find((s) => s.path === "/pulls/5/update-branch")?.body).toEqual(
      { method: "merge", expected: "e".repeat(40) },
    );
    expect(
      repo.find((s) => s.path === "/pulls/5/comments" && s.method === "POST")
        ?.body,
    ).toEqual({ path: "a", line: 1, body: "b" });
    expect(
      repo
        .filter((s) => s.path === "/pulls/5/comments" && s.method === "POST")
        .at(-1)?.body,
    ).toEqual({ path: "", line: 1, body: "Because.", inReplyTo: 7 });
  });

  it("sends whom each text mentions, the owner's teams by slug, and a pending review's when it's submitted", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    const said = "@mona and @acceptance/core, look";
    for (const [method, path, body] of [
      ["POST", "/issues", { title: "Wrap", body: said }],
      ["POST", "/issues/1/comments", { body: said }],
      ["PATCH", "/pulls/5", { body: said }],
      ["POST", "/pulls/5/reviews", { event: "COMMENT", body: said }],
      ["POST", "/pulls/5/comments", { body: said, path: "a", line: 1 }],
      ["POST", "/pulls/5/comments/7/replies", { body: said }],
    ] as const) {
      const before = w.sent.length;
      await call(w, method, PIN + path, { auth, body });
      const wrote = w.sent
        .slice(before)
        .find((s) => s.to === "repo" && s.method !== "GET");
      expect([path, wrote?.body]).toMatchObject([
        path,
        { body: said, mentions: [101], mentionedTeams: ["core"] },
      ]);
    }
    // Past one text's limit, the write goes ahead and its answer says who wasn't told.
    const crowd = Array.from({ length: 22 }, (_, i) => "@p" + String(i + 1));
    const left = await call(w, "POST", PIN + "/issues/1/comments", {
      auth,
      body: { body: crowd.join(" ") },
    });
    expect(left.status).toBe(201);
    expect(left.headers.get("x-githost-not-told")).toBe("p21, p22");
    const before = w.sent.length;
    await call(w, "POST", PIN + "/pulls/5/reviews", {
      auth,
      body: { comments: [{ body: said, path: "a", line: 1 }] },
    });
    const draft = w.sent
      .slice(before)
      .find((s) => s.to === "repo" && s.method === "POST");
    expect(draft?.body).toBeDefined();
    expect(JSON.stringify(draft?.body)).not.toContain("mention");
  });

  it("refuses a stranger's write 401 before any Domain, a non-number 404, and other methods 405", async () => {
    const w = fakeWorld();
    const merge = await call(w, "PUT", PIN + "/pulls/5/merge", { body: {} });
    expect(merge.status).toBe(401);
    expect(w.sent.filter((s) => s.to === "repo")).toEqual([]);
    const auth = "Bearer " + w.accounts.person.token;
    expect((await call(w, "GET", PIN + "/pulls/x", { auth })).status).toBe(404);
    expect((await call(w, "DELETE", PIN + "/pulls/5", { auth })).status).toBe(
      405,
    );
    expect(
      (await call(w, "POST", PIN + "/merge-queue", { auth, body: {} })).status,
    ).toBe(405);
  });

  it("reads a review, its comments, a thread, the repository's comments, the reviewers asked, and whether it merged", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    const get = (path: string) => call(w, "GET", PIN + path, { auth });
    const review = await get("/pulls/5/reviews/3");
    expect(review.status, JSON.stringify(review.body)).toBe(200);
    expect(review.body).toMatchObject({ id: 3, state: "APPROVED" });
    expect((await get("/pulls/5/reviews/9")).status).toBe(404);
    const ofReview = await get("/pulls/5/reviews/3/comments?per_page=1");
    expect(ofReview.body).toMatchObject([{ id: 7, pull_request_review_id: 3 }]);
    expect(ofReview.headers.get("link")).toContain('rel="next"');
    const all = await get("/pulls/comments");
    expect(all.body).toMatchObject([{ id: 7, path: "a" }]);
    const one = await get("/pulls/comments/7");
    expect(one.body).toMatchObject({ id: 7, body: "Why?" });
    expect((await get("/pulls/comments/8")).status).toBe(404);
    expect((await get("/pulls/comments/x")).status).toBe(404);
    const thread = await get("/pulls/5/threads/7");
    expect(thread.body).toMatchObject({
      id: 7,
      is_resolved: false,
      comments: [{ id: 7 }],
    });
    const asked = await get("/pulls/5/requested_reviewers");
    expect(asked.status).toBe(200);
    expect(asked.body).toMatchObject({ users: [], teams: [] });
    // Open, not merged: GitHub's 404.
    expect((await get("/pulls/5/merge")).status).toBe(404);
    const paths = w.sent.filter((s) => s.to === "repo").map((s) => s.path);
    expect(paths).toContain("/pulls/comments?limit=30");
    expect(paths).toContain("/pulls/5/reviews/3/comments?limit=1");
  });
});
