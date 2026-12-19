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
  it("answers on every route exactly as for a repository that never was, signed in or out", async () => {
    const routes = [
      ["GET", ""],
      ["GET", "/commits"],
      ["GET", "/contents/Home.md"],
      ["GET", "/readme"],
      ["GET", "/issues"],
      ["GET", "/collaborators"],
      ["PATCH", ""],
      ["DELETE", ""],
    ] as const;
    for (const [method, sub] of routes)
      for (const who of ["signed out", "person"] as const) {
        const answer = async (name: string) => {
          const w = fakeWorld({ repos });
          const r = await call(
            w,
            method,
            "/api/v3/repos/acceptance/" + name + sub,
            {
              ...(who === "signed out"
                ? {}
                : { auth: "Bearer " + w.accounts.person.token }),
            },
          );
          const repo = w.sent.filter((s) => s.to === "repo");
          return {
            status: r.status,
            // The fake's code service answers any name, and its URLs and etag say the name it was
            // asked, so the name a wiki goes on under shows there. The real system's don't: on
            // githost.ai (2026-12-19, signed out), a name no repository can have and a missing one
            // answered the repository, contents, readme, commits, issues, collaborators and branches
            // with equal bodies and equal headers, none of them an etag (all but date, cf-ray,
            // report-to and the rate limit's reset and remaining, which change every request).
            headers: [...r.headers].filter(
              ([k]) => k !== "date" && k !== "etag",
            ),
            body: JSON.stringify(r.body)
              .replaceAll("~" + name, name)
              .replaceAll(name, "<name>"),
            repo: repo.length,
            directory: w.sent.filter((s) => s.to === "directory").length,
          };
        };
        const wiki = await answer("Pin.Wiki");
        // A name that isn't a wiki's asks the directory nothing more; any `.wiki` name one read more.
        const { directory: _, ...asAny } = wiki;
        const { directory: __, ...never } = await answer("never");
        expect({ method, sub, who, ...asAny }).toEqual({
          method,
          sub,
          who,
          ...never,
        });
        expect({ method, sub, who, ...wiki }).toEqual({
          method,
          sub,
          who,
          ...(await answer("nothing.wiki")),
        });
        expect(wiki.repo).toBe(0);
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
