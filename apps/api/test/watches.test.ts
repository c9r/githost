// A repository's path watches through api (rest/watches-ops.ts): 401 before any Domain, 422 for a
// definition without paths, and each method fronting the Repo's /watches route.
import { describe, expect, it } from "vitest";
import { fakeWorld } from "./fakes.ts";
import { call } from "./http.ts";

const BASE = "/api/v3/repos/acceptance/pin/watches";

describe("GET|PUT|DELETE /repos/:owner/:repo/watches[/:id]", () => {
  it("refuses the anonymous 401 before any Domain", async () => {
    for (const [method, path] of [
      ["GET", BASE],
      ["GET", BASE + "/docs"],
      ["PUT", BASE + "/docs"],
      ["DELETE", BASE + "/docs"],
    ] as const) {
      const w = fakeWorld();
      const r = await call(w, method, path, {
        ...(method === "PUT" ? { body: { paths: ["docs/**"] } } : {}),
      });
      expect([method, path, r.status]).toEqual([method, path, 401]);
      expect(w.sent.filter((s) => s.to === "repo")).toEqual([]);
    }
  });

  it("answers 422 for a watch without paths, before the Repo", async () => {
    const w = fakeWorld();
    const r = await call(w, "PUT", BASE + "/docs", {
      auth: "Bearer " + w.accounts.person.token,
      body: { ref: "main" },
    });
    expect(r.status).toBe(422);
    expect(
      w.sent.filter((s) => s.to === "repo" && s.path.includes("watches")),
    ).toEqual([]);
  });

  it("answers 405 for a write to the list", async () => {
    const w = fakeWorld();
    const r = await call(w, "POST", BASE, {
      auth: "Bearer " + w.accounts.person.token,
      body: { paths: ["docs/**"] },
    });
    expect(r.status).toBe(405);
  });
});
