// REST v3's CI writes and branch protection through api: the routing, the caller's seal on the
// Repo call, and what only api adds (401 before any Domain, 201, 204, 405). What each answers is
// @githost/rest's, tested there.
import { describe, expect, it } from "vitest";
import { fakeWorld } from "./fakes.ts";
import { call } from "./http.ts";

const PIN = "/api/v3/repos/acceptance/pin";
const SHA = "e".repeat(40);

describe("REST v3 CI and branch protection", () => {
  it("reports a check run and a status, and writes, reads and deletes a rule, on the caller's seal", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    const check = await call(w, "POST", PIN + "/check-runs", {
      auth,
      body: {
        name: "gate",
        head_sha: SHA,
        status: "completed",
        conclusion: "success",
      },
    });
    expect(check.status).toBe(201);
    expect(check.headers.get("location")).toMatch(/\/check-runs\/3$/);
    const st = await call(w, "POST", PIN + "/statuses/" + SHA, {
      auth,
      body: { state: "success", context: "ci" },
    });
    expect(st.status).toBe(201);
    const rule = await call(
      w,
      "PUT",
      PIN + "/branches/project%2F*/protection",
      {
        auth,
        body: { enforce_admins: true, restrictions: null },
      },
    );
    expect(rule.status).toBe(200);
    expect(rule.body).toMatchObject({
      enforce_admins: { enabled: true },
      pattern: "refs/heads/project/*",
    });
    expect(
      (await call(w, "GET", PIN + "/branches/main/protection", { auth }))
        .status,
    ).toBe(200);
    expect(
      (await call(w, "DELETE", PIN + "/branches/main/protection", { auth }))
        .status,
    ).toBe(204);
    const repo = w.sent.filter((s) => s.to === "repo");
    expect(repo.map((s) => s.method + " " + s.path)).toEqual([
      "POST /ci/checks",
      "POST /ci/statuses/" + SHA,
      "PUT /protection/project%2F*",
      "GET /protection/main",
      "DELETE /protection/main",
    ]);
    expect(repo.every((s) => s.authorization !== null)).toBe(true);
  });

  it("refuses a stranger's write 401 before any Domain, and other methods 405", async () => {
    const w = fakeWorld();
    expect(
      (
        await call(w, "POST", PIN + "/check-runs", {
          body: { name: "x", head_sha: SHA },
        })
      ).status,
    ).toBe(401);
    expect(
      (await call(w, "DELETE", PIN + "/branches/main/protection")).status,
    ).toBe(401);
    expect(w.sent.filter((s) => s.to === "repo")).toEqual([]);
    const auth = "Bearer " + w.accounts.person.token;
    expect((await call(w, "GET", PIN + "/check-runs", { auth })).status).toBe(
      405,
    );
    expect(
      (
        await call(w, "POST", PIN + "/branches/main/protection", {
          auth,
          body: {},
        })
      ).status,
    ).toBe(405);
  });
});
