// REST v3 through api: the caller, the seal on the Domain call, and what only api adds (paging
// parameters, Link, ETag and 304, 301). What each read answers is @githost/rest's, tested there.
import { describe, expect, it } from "vitest";
import {
  notModified,
  pageQueryOf,
  pageResponse,
} from "../src/rest/rest-http.ts";
import { REPO_VIEW, fakeWorld } from "./fakes.ts";
import { ORIGIN, call } from "./http.ts";

describe("GET /api/v3/repos/:owner/:repo", () => {
  it("answers a stranger, charged to its address, with the repository and its ETag", async () => {
    const w = fakeWorld();
    const r = await call(w, "GET", "/api/v3/repos/acceptance/pin");
    expect(r.status).toBe(200);
    expect(r.headers.get("etag")).toBe('"' + REPO_VIEW.repo.version + '"');
    expect(r.headers.get("x-github-media-type")).toBe("github.v3; format=json");
    expect(r.body).toMatchObject({
      id: 501,
      name: "pin",
      full_name: "acceptance/pin",
    });
    expect(w.anon.keys).toHaveLength(1);
    const repo = w.sent.filter((s) => s.to === "repo");
    expect(
      repo.map((s) => [s.name, s.method, s.path, s.authorization]),
    ).toEqual([["r501", "GET", "/", null]]);
  });

  it("answers 304 for If-None-Match naming its ETag", async () => {
    const w = fakeWorld();
    const first = await call(w, "GET", "/api/v3/repos/acceptance/pin");
    const etag = first.headers.get("etag") ?? "";
    const r = await call(w, "GET", "/api/v3/repos/acceptance/pin", {
      headers: { "if-none-match": etag },
    });
    expect([r.status, r.body, r.headers.get("etag")]).toEqual([
      304,
      null,
      etag,
    ]);
  });

  it("calls the Domain on the caller's seal", async () => {
    const w = fakeWorld();
    const r = await call(w, "GET", "/api/v3/repos/acceptance/pin", {
      auth: "Bearer " + w.accounts.person.token,
    });
    expect(r.status).toBe(200);
    const [repo] = w.sent.filter((s) => s.to === "repo");
    expect(repo?.authorization).toMatch(/^Bearer \S+$/);
    expect(w.credentials.keys.length + w.anon.keys.length).toBeGreaterThan(0);
  });

  it("verifies a new credential even when anonymous requests have spent the address", async () => {
    // One anonymous request a key: the second from the address is shed.
    const w = fakeWorld({ anonAllow: 1 });
    expect((await call(w, "GET", "/api/v3/repos/acceptance/pin")).status).toBe(
      200,
    );
    expect((await call(w, "GET", "/api/v3/repos/acceptance/pin")).status).toBe(
      429,
    );
    // A credential not verified yet charges the address's own verify bucket, as git does.
    const r = await call(w, "GET", "/api/v3/repos/acceptance/pin", {
      auth: "Bearer " + w.accounts.person.token,
    });
    expect(r.status).toBe(200);
    expect(w.anon.keys.filter((k) => k.startsWith("verify:"))).toHaveLength(1);
  });

  it("refuses a bad credential 401, before any Domain", async () => {
    const w = fakeWorld();
    const r = await call(w, "GET", "/api/v3/repos/acceptance/pin", {
      auth: "Bearer ghp_nobody",
    });
    expect(r.status).toBe(401);
    expect(w.sent.filter((s) => s.to === "repo")).toEqual([]);
  });

  it("answers 404 for a repository the directory doesn't name", async () => {
    const w = fakeWorld();
    const r = await call(w, "GET", "/api/v3/repos/acceptance/none");
    expect(r.status).toBe(404);
  });

  it("is GET only, and nothing else under /api/v3 answers", async () => {
    const w = fakeWorld();
    expect(
      (await call(w, "DELETE", "/api/v3/repos/acceptance/pin")).status,
    ).toBe(405);
    expect((await call(w, "GET", "/api/v3/nothing/here")).status).toBe(404);
  });
});

describe("GET /api/v3/repositories/:id", () => {
  it("answers the repository by id with its ETag; 404 for an id that isn't a number", async () => {
    const w = fakeWorld();
    const r = await call(w, "GET", "/api/v3/repositories/501");
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ id: 501, full_name: "acceptance/pin" });
    expect(r.headers.get("etag")).toBe('"' + REPO_VIEW.repo.version + '"');
    expect((await call(w, "GET", "/api/v3/repositories/x1")).status).toBe(404);
  });
});

describe("POST /api/v3/repos/:owner/:repo/pulls", () => {
  it("opens the pull on the caller's seal: 201 with GitHub's pull request and its Location", async () => {
    const w = fakeWorld();
    const r = await call(w, "POST", "/api/v3/repos/acceptance/pin/pulls", {
      auth: "Bearer " + w.accounts.person.token,
      body: { title: "Trim the footer", head: "trim-footer", base: "main" },
    });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ number: 5, state: "open" });
    expect(r.headers.get("location")).toBe(
      ORIGIN + "/api/v3/repos/acceptance/pin/pulls/5",
    );
    const [open] = w.sent.filter((s) => s.to === "repo");
    expect([open?.name, open?.method, open?.path]).toEqual([
      "r501",
      "POST",
      "/pulls",
    ]);
    expect(open?.authorization).toMatch(/^Bearer \S+$/);
  });

  it("refuses a stranger 401 and a body that isn't JSON 400, before any Domain", async () => {
    const w = fakeWorld();
    const anon = await call(w, "POST", "/api/v3/repos/acceptance/pin/pulls", {
      body: { title: "t", head: "a", base: "main" },
    });
    expect(anon.status).toBe(401);
    const bad = await call(w, "POST", "/api/v3/repos/acceptance/pin/pulls", {
      auth: "Bearer " + w.accounts.person.token,
      raw: "not json",
    });
    expect(bad.status).toBe(400);
    expect(w.sent.filter((s) => s.to === "repo")).toEqual([]);
  });
});

describe("REST's HTTP", () => {
  const url = (q: string) => new URL(ORIGIN + "/api/v3/user/repos" + q);

  it("reads cursor and per_page, and refuses a page number past 1", () => {
    expect(pageQueryOf(url("?per_page=5&cursor=abc"))).toEqual({
      cursor: "abc",
      limit: 5,
    });
    expect(pageQueryOf(url("?page=1"))).toEqual({
      cursor: undefined,
      limit: undefined,
    });
    expect(() => pageQueryOf(url("?page=2"))).toThrow(/Link/);
    expect(() => pageQueryOf(url("?per_page=x"))).toThrow(/whole/);
  });

  it("links the next page on the public origin, with the request's own query", async () => {
    const r = pageResponse("https://githost.test", url("?per_page=2&page=1"), {
      items: [1, 2],
      next: "n2",
    });
    expect(r.headers.get("link")).toBe(
      '<https://githost.test/api/v3/user/repos?per_page=2&cursor=n2>; rel="next"',
    );
    expect(await r.json()).toEqual([1, 2]);
    const last = pageResponse("https://githost.test", url(""), {
      items: [],
      next: null,
    });
    expect(last.headers.get("link")).toBeNull();
  });

  it("matches If-None-Match by any listed tag, weak or strong, or *", () => {
    const req = (v: string) =>
      new Request(ORIGIN, { headers: { "if-none-match": v } });
    expect(notModified(req('"a", W/"v7"'), '"v7"')).toBe(true);
    expect(notModified(req("*"), '"v7"')).toBe(true);
    expect(notModified(req('"v6"'), '"v7"')).toBe(false);
    expect(notModified(new Request(ORIGIN), '"v7"')).toBe(false);
  });
});
