// What every /api/v3 answer has in common (rest/conventions.ts): a tag on each JSON read and its
// 304, HEAD, a 405's Allow, and an error's shape.
import { afterEach, describe, expect, it, vi } from "vitest";
import { allowedAt } from "../src/rest/conventions.ts";
import { fakeWorld, field } from "./fakes.ts";
import { call } from "./http.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

const PIN = "/api/v3/repos/acceptance/pin";

describe("a read's tag", () => {
  it("is on a list as on a single thing, and answers 304 until the body changes", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    for (const path of ["/pulls", "/pulls/5", "/issues", "/labels"]) {
      const first = await call(w, "GET", PIN + path, { auth });
      const tag = first.headers.get("etag") ?? "";
      expect([path, first.status]).toEqual([path, 200]);
      expect(tag).toMatch(/^W\/"[\w-]{22}"$/);
      const ask = (named: string) =>
        call(w, "GET", PIN + path, {
          auth,
          headers: { "if-none-match": named },
        });
      const same = await ask('"other", ' + tag);
      expect([path, same.status, same.headers.get("etag")]).toEqual([
        path,
        304,
        tag,
      ]);
      expect((await ask('W/"other"')).status).toBe(200);
    }
  });

  it("isn't on an error or a write", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    const missing = await call(w, "GET", "/api/v3/no/such/route", {
      auth,
      headers: { "if-none-match": "*" },
    });
    expect([missing.status, missing.headers.get("etag")]).toEqual([404, null]);
    const written = await call(w, "PATCH", PIN + "/pulls/5", {
      auth,
      body: { body: "Shorter." },
    });
    expect([written.status, written.headers.get("etag")]).toEqual([200, null]);
  });

  it("comes with how often to poll, on a feed, its 304 too", async () => {
    // The fake's events are as old as the clock says.
    vi.spyOn(Date, "now").mockReturnValue(Date.now());
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    const r = await call(w, "GET", PIN + "/events", { auth });
    const again = await call(w, "GET", PIN + "/events", {
      auth,
      headers: { "if-none-match": r.headers.get("etag") ?? "" },
    });
    expect([r.status, again.status]).toEqual([200, 304]);
    for (const a of [r, again])
      expect(a.headers.get("x-poll-interval")).toBe("60");
  });
});

describe("HEAD", () => {
  it("answers as GET does, without the body", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    for (const path of [PIN, PIN + "/pulls", "/api/v3/user"]) {
      const get = await call(w, "GET", path, { auth });
      const head = await call(w, "HEAD", path, { auth });
      expect([path, head.status, head.headers.get("etag")]).toEqual([
        path,
        200,
        get.headers.get("etag"),
      ]);
      expect(head.body ?? "").toBe("");
    }
  });
});

describe("an error", () => {
  it("says where it's documented and its status", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    const r = await call(w, "GET", "/api/v3/no/such/route", { auth });
    expect(r.body).toEqual({
      type: "not-found",
      message: "Not Found",
      documentation_url: "http://localhost:7800/docs/api/v3",
      status: "404",
    });
  });

  it("names the methods a path does take, when the method is what's wrong", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    const r = await call(w, "PUT", PIN + "/pulls", { auth, body: {} });
    expect([r.status, r.headers.get("allow")]).toEqual([
      405,
      "GET, HEAD, POST",
    ]);
    expect(field(r.body, "status")).toBe("405");
  });

  it("reads a path's methods from the route table", () => {
    expect(allowedAt("/api/v3/orgs/acme/teams/core")).toEqual([
      "DELETE",
      "GET",
      "HEAD",
      "PATCH",
    ]);
    expect(allowedAt("/api/v3/repos/o/r/contents/a/b.txt")).toEqual([
      "DELETE",
      "GET",
      "HEAD",
      "PUT",
    ]);
    expect(allowedAt("/api/v3/no/such")).toEqual([]);
  });
});
