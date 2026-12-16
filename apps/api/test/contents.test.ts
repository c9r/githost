// Commits on the caller's behalf through REST v3 (rest-ops' contents-ops.ts, @githost/rest/contents):
// POST /files and GitHub's PUT and DELETE contents. The Repo object decides who may write; these
// check the body's GitHub shapes, the Repo call it makes, and how the Repo's refusals read.
import { describe, expect, it } from "vitest";
import { fakeWorld, type FakeWorld } from "./fakes.ts";
import { call } from "./http.ts";

const R = "/api/v3/repos/acceptance/pin";
const SHA = "e".repeat(40);

/** The one commit sent to the Repo object: its object, method, path and body. */
function commitSent(w: FakeWorld) {
  const sent = w.sent.filter((s) => s.to === "repo" && s.path === "/commits");
  expect(sent).toHaveLength(1);
  const [one] = sent;
  return one;
}

const as = (w: FakeWorld) => "Bearer " + w.accounts.person.token;

describe("POST /api/v3/repos/:owner/:repo/files", () => {
  it("commits the edits on the caller's seal: Base64 decoded, modes as numbers, refs/heads/ dropped", async () => {
    const w = fakeWorld();
    const r = await call(w, "POST", R + "/files", {
      auth: as(w),
      body: {
        branch: "refs/heads/main",
        expect: SHA,
        message: "Plan",
        edits: [
          { path: "PLAN.md", content: "plan\n", mode: "100755" },
          { path: "logo.bin", content_base64: "AAE=\n" },
          { path: "old.md", delete: true },
        ],
      },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body).toMatchObject({
      commit: { sha: "c".repeat(40), tree: { sha: "d".repeat(40) } },
      old: "a".repeat(40),
      files: { "PLAN.md": "b".repeat(40) },
    });
    const sent = commitSent(w);
    expect(sent?.name).toBe("r501");
    expect(sent?.authorization).toMatch(/^Bearer \S+$/);
    expect(sent?.body).toEqual({
      branch: "main",
      expect: SHA,
      message: "Plan\n",
      edits: [
        { path: "PLAN.md", contentBase64: "cGxhbgo=", mode: 0o100755 },
        { path: "logo.bin", contentBase64: "AAE=" },
        { path: "old.md", delete: true },
      ],
    });
  });

  it("starts a branch at from, sending no expect", async () => {
    const w = fakeWorld();
    const r = await call(w, "POST", R + "/files", {
      auth: as(w),
      body: {
        branch: "topic",
        from: "refs/heads/main",
        edits: [{ path: "a.md", content: "a\n" }],
      },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(commitSent(w)?.body).toMatchObject({
      branch: "topic",
      from: "main",
      message: "Edit a.md\n",
    });
    expect(commitSent(w)?.body).not.toHaveProperty("expect");
  });

  it("refuses a malformed body 422 before any Repo call, and a stranger 401", async () => {
    const bodies: unknown[] = [
      { edits: [] },
      { expect: SHA, edits: [{ path: "a.md" }] },
      { expect: SHA, edits: [{ path: "a.md", content: "a", delete: true }] },
      { expect: SHA, edits: [{ path: "a.md", content_base64: "!!" }] },
      { expect: SHA, edits: [{ path: "a.md", content: "a", mode: "120000" }] },
      { expect: SHA, edits: [{ path: "a.md", content: "a", base: "abc" }] },
      { expect: "main", edits: [{ path: "a.md", content: "a" }] },
      { edits: [{ path: "a.md", content: "a" }] },
      { from: "main", edits: [{ path: "a.md", content: "a" }] },
      {
        branch: "t",
        from: "main",
        expect: SHA,
        edits: [{ path: "a.md", content: "a" }],
      },
      { expect: SHA, message: " ", edits: [{ path: "a.md", content: "a" }] },
    ];
    const w = fakeWorld();
    for (const body of bodies) {
      const r = await call(w, "POST", R + "/files", { auth: as(w), body });
      expect(r.status, JSON.stringify(body)).toBe(422);
    }
    const anon = await call(w, "POST", R + "/files", {
      body: { expect: SHA, edits: [{ path: "a.md", content: "a" }] },
    });
    expect(anon.status).toBe(401);
    expect(w.sent.filter((s) => s.path === "/commits")).toEqual([]);
  });

  it("answers a retry whose first try landed 200, already, with the tip and no message it didn't write", async () => {
    const w = fakeWorld();
    const r = await call(w, "POST", R + "/files", {
      auth: as(w),
      body: {
        message: "Add",
        edits: [{ path: "already.md", content: "x", base: null }],
      },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({
      already: true,
      commit: { sha: "a".repeat(40) },
    });
    expect(JSON.stringify(r.body)).not.toContain('"message"');
  });

  it("passes the Repo's 409 on, naming the file", async () => {
    const w = fakeWorld();
    const r = await call(w, "POST", R + "/files", {
      auth: as(w),
      body: { edits: [{ path: "changed.md", content: "x", base: SHA }] },
    });
    expect(r.status).toBe(409);
    expect(JSON.stringify(r.body)).toMatch(/changed\.md/);
  });
});

describe("PUT /api/v3/repos/:owner/:repo/contents/*path", () => {
  it("creates a file (201) based on no file, and updates one (200) based on its sha", async () => {
    const w = fakeWorld();
    const created = await call(w, "PUT", R + "/contents/docs/a.md", {
      auth: as(w),
      body: { message: "Add", content: "YQo=", branch: "main" },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body).toMatchObject({
      content: {
        path: "docs/a.md",
        name: "a.md",
        sha: "b".repeat(40),
        size: 2,
      },
      commit: { sha: "c".repeat(40) },
    });
    expect(commitSent(w)?.body).toEqual({
      branch: "main",
      message: "Add\n",
      edits: [{ path: "docs/a.md", contentBase64: "YQo=", base: null }],
    });
    const w2 = fakeWorld();
    const updated = await call(w2, "PUT", R + "/contents/a.md", {
      auth: as(w2),
      body: { message: "Edit", content: "YQo=", sha: SHA },
    });
    expect(updated.status).toBe(200);
    expect(commitSent(w2)?.body).toMatchObject({
      edits: [{ path: "a.md", base: SHA }],
    });
  });

  it("refuses as GitHub a file already as asked: 422 without sha, 409 for a stale one", async () => {
    for (const [sha, status] of [
      [undefined, 422],
      [SHA, 409],
    ] as const) {
      const w = fakeWorld();
      const r = await call(w, "PUT", R + "/contents/already.md", {
        auth: as(w),
        body: {
          message: "Add",
          content: "YQo=",
          ...(sha === undefined ? {} : { sha }),
        },
      });
      expect(r.status, JSON.stringify(r.body)).toBe(status);
    }
  });

  it("answers as GitHub: 422 without message, content or (for a file there) sha; 409 for another sha", async () => {
    const w = fakeWorld();
    for (const body of [
      { content: "YQo=" },
      { message: "m" },
      { message: "m", content: "YQo=", sha: "x" },
    ]) {
      const r = await call(w, "PUT", R + "/contents/a.md", {
        auth: as(w),
        body,
      });
      expect(r.status, JSON.stringify(body)).toBe(422);
    }
    const unsupplied = await call(w, "PUT", R + "/contents/changed.md", {
      auth: as(w),
      body: { message: "m", content: "YQo=" },
    });
    expect(unsupplied.status).toBe(422);
    expect(JSON.stringify(unsupplied.body)).toMatch(/sha/);
    const mismatched = await call(w, "PUT", R + "/contents/changed.md", {
      auth: as(w),
      body: { message: "m", content: "YQo=", sha: SHA },
    });
    expect(mismatched.status).toBe(409);
    expect(JSON.stringify(mismatched.body)).toContain(
      "changed.md does not match " + SHA,
    );
  });
});

describe("DELETE /api/v3/repos/:owner/:repo/contents/*path", () => {
  it("deletes the file at sha: 200 with no content", async () => {
    const w = fakeWorld();
    const r = await call(w, "DELETE", R + "/contents/a.md", {
      auth: as(w),
      body: { message: "Remove", sha: SHA },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({
      content: null,
      commit: { sha: "c".repeat(40) },
    });
    expect(commitSent(w)?.body).toEqual({
      message: "Remove\n",
      edits: [{ path: "a.md", delete: true, base: SHA }],
    });
  });

  it("422 without sha or message; 404 for a file that isn't there; 409 for another sha", async () => {
    const w = fakeWorld();
    for (const body of [{ message: "m" }, { sha: SHA }]) {
      const r = await call(w, "DELETE", R + "/contents/a.md", {
        auth: as(w),
        body,
      });
      expect(r.status, JSON.stringify(body)).toBe(422);
    }
    const gone = await call(w, "DELETE", R + "/contents/gone.md", {
      auth: as(w),
      body: { message: "m", sha: SHA },
    });
    expect(gone.status).toBe(404);
    const changed = await call(w, "DELETE", R + "/contents/changed.md", {
      auth: as(w),
      body: { message: "m", sha: SHA },
    });
    expect(changed.status).toBe(409);
  });
});
