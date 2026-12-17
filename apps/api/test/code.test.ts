// REST v3's code reads through api (code-ops.ts): what only api adds to @githost/rest/code's and
// listCommits' answers, which are tested there. A blob's base64 wrapped in GitHub's JSON as it
// streams, raw bytes for the raw media type, and a list's Link header carrying the cursor.
import { describe, expect, it } from "vitest";
import { fakeWorld } from "./fakes.ts";
import { ORIGIN, call } from "./http.ts";

const R = "/api/v3/repos/acceptance/pin";
/** A listed commit's sha. */
const shaOf = (c: unknown): unknown =>
  typeof c === "object" && c !== null && "sha" in c ? c.sha : undefined;

const BLOB = "a".repeat(40);

describe("GET /api/v3/repos/:owner/:repo/git/blobs/:sha", () => {
  it("wraps the blob's base64 in GitHub's body as it streams, and gives raw bytes for the raw media type", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    const r = await call(w, "GET", R + "/git/blobs/" + BLOB, { auth });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toEqual({
      sha: BLOB,
      node_id: BLOB,
      size: 8,
      url: ORIGIN + "/api/v3/repos/acceptance/pin/git/blobs/" + BLOB,
      content: btoa("# Kiosk\n"),
      encoding: "base64",
    });
    const [read] = w.sent.filter((s) => s.path === "/code/blob");
    expect(read?.body).toMatchObject({
      params: { oid: BLOB, encoding: "base64" },
    });
    const raw = await call(w, "GET", R + "/git/blobs/" + BLOB, {
      auth,
      headers: { Accept: "application/vnd.github.raw" },
    });
    expect(raw.status).toBe(200);
    expect(raw.body).toBe("# Kiosk\n");
    expect(raw.headers.get("content-type")).toBe("application/vnd.github.raw");
  });

  it("answers 404 for an id that isn't 40 hex, without a code read", async () => {
    const w = fakeWorld();
    const r = await call(w, "GET", R + "/git/blobs/main", {
      auth: "Bearer " + w.accounts.person.token,
    });
    expect(r.status).toBe(404);
    expect(w.sent.filter((s) => s.path.startsWith("/code/"))).toEqual([]);
  });
});

describe("GET /api/v3/repos/:owner/:repo/contents/*path", () => {
  it("gives a file's bytes for the raw media type, its blob the ETag", async () => {
    const w = fakeWorld();
    const r = await call(w, "GET", R + "/contents/README.md?ref=main", {
      auth: "Bearer " + w.accounts.person.token,
      headers: { Accept: "application/vnd.github.raw+json" },
    });
    expect(r.status).toBe(200);
    expect(r.body).toBe("# Kiosk\n");
    expect(r.headers.get("etag")).toBe('"' + BLOB + '"');
  });
});

describe("a README rendered", () => {
  it("is sandboxed: opened as a page on the sessions' origin, it runs nothing", async () => {
    const w = fakeWorld();
    const r = await call(w, "GET", R + "/readme?ref=main", {
      auth: "Bearer " + w.accounts.person.token,
      headers: { Accept: "application/vnd.github.html+json" },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.headers.get("content-type")).toContain("text/html");
    expect(r.headers.get("content-security-policy")).toBe("sandbox");
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
  });
});

describe("GET /api/v3/repos/:owner/:repo/commits", () => {
  it("pages with the Link header's cursor, which resumes where the page stopped", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    const first = await call(w, "GET", R + "/commits?per_page=2", { auth });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(Array.isArray(first.body) ? first.body.length : 0).toBe(2);
    const link = first.headers.get("link") ?? "";
    const next = /<([^>]+)>; rel="next"/.exec(link)?.[1];
    expect(next).toBe(
      ORIGIN +
        R +
        "/commits?per_page=2&cursor=" +
        (2).toString(16).padStart(40, "0"),
    );
    const second = await call(
      w,
      "GET",
      new URL(next ?? "").pathname + new URL(next ?? "").search,
      { auth },
    );
    expect(Array.isArray(second.body) ? second.body.map(shaOf) : []).toEqual(
      [3, 4].map((i) => i.toString(16).padStart(40, "0")),
    );
  });

  it("refuses a per_page or page that isn't a positive integer, 422", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    for (const q of ["per_page=0", "per_page=x", "page=-1", "page=1.5"]) {
      const r = await call(w, "GET", R + "/commits?" + q, { auth });
      expect(r.status, q).toBe(422);
    }
  });
});

describe("GET /api/v3/repos/:owner/:repo/tarball/*ref", () => {
  it("streams the engine's archive with its length, named for the repository and the ref", async () => {
    const w = fakeWorld();
    const r = await call(w, "GET", R + "/tarball/feature/x", {
      auth: "Bearer " + w.accounts.person.token,
    });
    expect(r.status).toBe(200);
    expect(r.body).toBe("tgz");
    expect(r.headers.get("content-length")).toBe("3");
    expect(r.headers.get("content-disposition")).toBe(
      "attachment; filename=pin-feature-x.tar.gz",
    );
    const [read] = w.sent.filter((s) => s.path === "/code/archive");
    expect(read?.body).toMatchObject({
      params: { ref: "feature/x", format: "tar.gz" },
    });
  });
});
