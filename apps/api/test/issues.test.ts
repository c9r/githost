// REST v3's issues area through api: the routing, the caller's seal on the Repo call, and what only
// api adds (401 before any Domain, 201 and Location, ETag and 304, 404 for a number that isn't
// one). What each call answers is @githost/rest's, tested there.
import { describe, expect, it } from "vitest";
import { fakeWorld } from "./fakes.ts";
import { ORIGIN, call } from "./http.ts";

const PIN = "/api/v3/repos/acceptance/pin";

describe("REST v3 issues", () => {
  it("opens an issue on the caller's seal: 201 with its Location", async () => {
    const w = fakeWorld();
    const r = await call(w, "POST", PIN + "/issues", {
      auth: "Bearer " + w.accounts.person.token,
      body: { title: "The header overlaps", assignees: ["mona/scout"] },
    });
    expect(r.status).toBe(201);
    const number = (r.body as { number: number }).number;
    expect(r.headers.get("location")).toBe(
      ORIGIN + PIN + "/issues/" + String(number),
    );
    const [open] = w.sent.filter((s) => s.to === "repo");
    expect([open?.name, open?.method, open?.path]).toEqual([
      "r501",
      "POST",
      "/issues",
    ]);
    expect(open?.authorization).toMatch(/^Bearer \S+$/);
  });

  it("reads an issue with an ETag, and answers 304 to it", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    const r = await call(w, "GET", PIN + "/issues/1", { auth });
    expect(r.status).toBe(200);
    const etag = r.headers.get("etag");
    expect(etag).toMatch(/^".+"$/);
    const again = await call(w, "GET", PIN + "/issues/1", {
      auth,
      headers: { "If-None-Match": etag ?? "" },
    });
    expect(again.status).toBe(304);
  });

  it("edits, comments, reacts, and makes labels and milestones", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    const patched = await call(w, "PATCH", PIN + "/issues/1", {
      auth,
      body: { state: "closed" },
    });
    expect([patched.status, (patched.body as { state: string }).state]).toEqual(
      [200, "closed"],
    );
    const statuses = await Promise.all(
      (
        [
          ["/issues/1/comments", { body: "Seen it." }],
          ["/issues/1/reactions", { content: "rocket" }],
          ["/issues/comments/1/reactions", { content: "heart" }],
          ["/labels", { name: "bug" }],
          ["/milestones", { title: "v1" }],
        ] as const
      ).map(async ([path, body]) => {
        const r = await call(w, "POST", PIN + path, { auth, body });
        return r.status;
      }),
    );
    expect(statuses).toEqual([201, 201, 201, 201, 201]);
    expect(
      w.sent
        .filter((s) => s.to === "repo" && s.method !== "GET")
        .map((s) => s.method + " " + s.path)
        .sort(),
    ).toEqual([
      "PATCH /issues/1",
      "POST /issues/1/comments",
      "POST /issues/1/reactions",
      "POST /issues/comments/1/reactions",
      "POST /milestones",
      "PUT /labels/bug",
    ]);
  });

  it("refuses a stranger's write 401 before any Domain, a non-number 404, and other methods 405", async () => {
    const w = fakeWorld();
    const anon = await call(w, "POST", PIN + "/issues", {
      body: { title: "t" },
    });
    expect(anon.status).toBe(401);
    expect(w.sent.filter((s) => s.to === "repo")).toEqual([]);
    const auth = "Bearer " + w.accounts.person.token;
    expect((await call(w, "GET", PIN + "/issues/x1", { auth })).status).toBe(
      404,
    );
    expect((await call(w, "DELETE", PIN + "/issues/1", { auth })).status).toBe(
      405,
    );
    expect((await call(w, "GET", PIN + "/labels", { auth })).status).toBe(405);
  });
});
