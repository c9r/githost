// Imports through api (src/rest/imports-ops.ts): the routing, both name forms, S(api, imports) on
// the caller's seal on the one RepoService call, what only api checks (401 before any call, a
// part's length), and RepoService's answer passed on as it came (409 here).
import { describe, expect, it } from "vitest";
import { fakeWorld } from "./fakes.ts";
import { call } from "./http.ts";

const ID = "00000000-0000-4000-8000-000000000001";

describe("imports", () => {
  it("starts, refuses a direct part, carries a part and completes, on S(api, imports), in both name forms", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    for (const base of [
      "/api/repos/acceptance/pin/imports",
      "/api/repos/pin/imports",
    ]) {
      const started = await call(w, "POST", base, { auth });
      expect(started.status).toBe(201);
      expect(started.body).toEqual({
        id: ID,
        partSize: 64 << 20,
        direct: false,
      });
      expect(
        (await call(w, "GET", `${base}/${ID}/parts/1`, { auth })).status,
      ).toBe(404);
      const part = await call(w, "PUT", `${base}/${ID}/parts/1`, {
        auth,
        raw: "PACK",
        headers: { "content-length": "4" },
      });
      expect(part.status).toBe(200);
      expect(part.body).toEqual({ partNumber: 1, etag: "e1" });
      const done = await call(w, "POST", `${base}/${ID}/complete`, {
        auth,
        body: { parts: [{ partNumber: 1, etag: "e1" }] },
      });
      expect(done.status).toBe(409);
    }
    const sent = w.sent.filter((s) => s.to === "repo-service");
    expect(sent.map((s) => s.method + " " + s.path)).toEqual(
      [1, 2].flatMap(() => [
        "POST /imports/acceptance/pin",
        `GET /imports/acceptance/pin/${ID}/parts/1`,
        `PUT /imports/acceptance/pin/${ID}/parts/1`,
        `POST /imports/acceptance/pin/${ID}/complete`,
      ]),
    );
  });

  it("refuses a stranger 401 before any call, and a part without its length 411", async () => {
    const w = fakeWorld();
    expect((await call(w, "POST", "/api/repos/pin/imports")).status).toBe(401);
    expect(w.sent.filter((s) => s.to === "repo-service")).toEqual([]);
    const auth = "Bearer " + w.accounts.person.token;
    const part = await call(w, "PUT", `/api/repos/pin/imports/${ID}/parts/1`, {
      auth,
    });
    expect(part.status).toBe(411);
    expect(w.sent.filter((s) => s.to === "repo-service")).toEqual([]);
  });
});
