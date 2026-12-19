// A repository's wiki over REST v3: it's read and written by git, the web and MCP, and GitHub's API
// doesn't answer it as a repository.
import { describe, expect, it } from "vitest";
import { fakeWorld } from "./fakes.ts";
import { call } from "./http.ts";

/** pin's wiki, and an ordinary repository that took a name like one's before wikis. */
const repos = [
  { id: 901, owner_id: 1, name: "pin.wiki", wiki_of: 501 },
  { id: 902, owner_id: 1, name: "older.wiki" },
];

describe("a wiki over REST", () => {
  it("is 404 on every route under its name, and nothing is asked of its object", async () => {
    for (const [method, path] of [
      ["GET", "/api/v3/repos/acceptance/pin.wiki"],
      ["GET", "/api/v3/repos/acceptance/Pin.Wiki/commits"],
      ["PATCH", "/api/v3/repos/acceptance/pin.wiki"],
      ["DELETE", "/api/v3/repos/acceptance/pin.wiki"],
    ] as const) {
      const w = fakeWorld({ repos });
      const r = await call(w, method, path, {
        auth: "Bearer " + w.accounts.person.token,
      });
      expect([method, path, r.status]).toEqual([method, path, 404]);
      expect(w.sent.filter((s) => s.to === "repo")).toEqual([]);
    }
  });

  it("leaves an ordinary repository named like one, and every other name, as they were", async () => {
    const w = fakeWorld({ repos });
    const auth = "Bearer " + w.accounts.person.token;
    const older = await call(w, "GET", "/api/v3/repos/acceptance/older.wiki", {
      auth,
    });
    expect(older.status).toBe(200);
    const asked = fakeWorld({ repos });
    await call(asked, "GET", "/api/v3/repos/acceptance/pin", {
      auth: "Bearer " + asked.accounts.person.token,
    });
    const plain = fakeWorld();
    await call(plain, "GET", "/api/v3/repos/acceptance/pin", {
      auth: "Bearer " + plain.accounts.person.token,
    });
    // No read more than before for a name that can't be a wiki's.
    expect(asked.sent.length).toBe(plain.sent.length);
  });
});
