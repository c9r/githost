// The /api/v3 router's pure parts: route matching, every route's action, paging and Link.
import { describe, expect, it } from "vitest";
import { isAction } from "../src/auth/actions";
import { permissionsOf } from "../src/api/permissions";
import { linkHeader, matchRoute, paging, ROUTES } from "../src/api/v3";

/** The route `matchRoute` found, failing the test when the path matched none (or only other methods). */
function routeOf(m: ReturnType<typeof matchRoute>) {
  if (m === null || !("route" in m))
    throw new Error(`no route matched: ${JSON.stringify(m)}`);
  return m;
}

// The route requirements that are not actions.
const NOT_AN_ACTION: readonly string[] = ["user", "any", "public"];

describe("/api/v3 router", () => {
  it("every route names a known action, or user/public", () => {
    for (const r of ROUTES)
      expect(
        isAction(r.action) || NOT_AN_ACTION.includes(r.action),
        `${r.method} ${r.pattern}`,
      ).toBe(true);
    // Repository routes must be checked by can().
    for (const r of ROUTES)
      if (r.pattern.startsWith("/repos/:owner/:repo"))
        expect(isAction(r.action), r.pattern).toBe(true);
  });

  it("matches in order, decodes params, maps HEAD to GET, and reports allowed methods", () => {
    const m = matchRoute(ROUTES, "GET", "/repos/acceptance/a%20b");
    expect(routeOf(m).params).toEqual({
      owner: "acceptance",
      repo: "a b",
    });
    expect(matchRoute(ROUTES, "HEAD", "/user")).toMatchObject({ params: {} });
    expect(matchRoute(ROUTES, "DELETE", "/user")).toEqual({
      allowed: ["GET", "PATCH"],
    });
    expect(matchRoute(ROUTES, "GET", "/no/such")).toBeNull();
    // ci's literal `public-key` comes before its `:secret_name`.
    const k = matchRoute(
      ROUTES,
      "GET",
      "/repos/o/r/actions/secrets/public-key",
    );
    expect(routeOf(k).params.secret_name).toBeUndefined();
  });

  it("a `*name` before literal segments captures what lies between (branches and their protection)", () => {
    const at = (method: string, path: string) => {
      const m = matchRoute(ROUTES, method, path);
      return m !== null && "route" in m ? [m.route.pattern, m.params] : m;
    };
    expect(at("GET", "/repos/o/r/branches/feat/x/protection")).toEqual([
      "/repos/:owner/:repo/branches/*rest/protection",
      { owner: "o", repo: "r", rest: "feat/x" },
    ]);
    expect(at("PUT", "/repos/o/r/branches/main/protection")).toEqual([
      "/repos/:owner/:repo/branches/*rest/protection",
      { owner: "o", repo: "r", rest: "main" },
    ]);
    expect(at("GET", "/repos/o/r/branches/feat/x")).toEqual([
      "/repos/:owner/:repo/branches/*branch",
      { owner: "o", repo: "r", branch: "feat/x" },
    ]);
    expect(at("GET", "/repos/o/r/branches/feat%2Fx")).toEqual([
      "/repos/:owner/:repo/branches/*branch",
      { owner: "o", repo: "r", branch: "feat/x" },
    ]);
    expect(at("GET", "/repos/o/r/branches")).toEqual([
      "/repos/:owner/:repo/branches",
      { owner: "o", repo: "r" },
    ]);
    // The wildcard before a literal takes at least one segment: `branches/protection` is a branch.
    expect(at("GET", "/repos/o/r/branches/protection")).toEqual([
      "/repos/:owner/:repo/branches/*branch",
      { owner: "o", repo: "r", branch: "protection" },
    ]);
    expect(at("DELETE", "/repos/o/r/git/refs/heads%2Ffeat%2Fx")).toEqual([
      "/repos/:owner/:repo/git/refs/*ref",
      { owner: "o", repo: "r", ref: "heads/feat/x" },
    ]);
    expect(at("DELETE", "/repos/o/r/git/refs/heads/feat/x")).toEqual([
      "/repos/:owner/:repo/git/refs/*ref",
      { owner: "o", repo: "r", ref: "heads/feat/x" },
    ]);
  });

  it("a last `*name` segment captures the rest of the path (code's tags and releases)", () => {
    const t = matchRoute(ROUTES, "GET", "/repos/o/r/git/ref/tags/v1/rc%2F2");
    expect(routeOf(t).params).toEqual({
      owner: "o",
      repo: "r",
      rest: "v1/rc/2",
    });
    const e = matchRoute(ROUTES, "GET", "/repos/o/r/git/matching-refs/tags");
    expect(routeOf(e).route.pattern).toBe(
      "/repos/:owner/:repo/git/matching-refs/tags",
    );
    expect(matchRoute(ROUTES, "POST", "/repos/o/r/forks")).toMatchObject({
      params: { owner: "o", repo: "r" },
    });
    expect(
      matchRoute(ROUTES, "GET", "/repos/o/r/releases/latest"),
    ).toMatchObject({ route: { action: "contents:read" } });
  });

  it("pages: per_page ≤ 100, Link with prev/next/last/first", () => {
    const u = new URL("http://h/api/v3/x?page=2&per_page=500");
    const p = paging(u);
    expect(p).toEqual({ page: 2, perPage: 100 });
    const l = linkHeader(u, "http://h", p, false, 450)!;
    expect(l).toBe(
      '<http://h/api/v3/x?page=1&per_page=100>; rel="prev", <http://h/api/v3/x?page=3&per_page=100>; rel="next", ' +
        '<http://h/api/v3/x?page=5&per_page=100>; rel="last", <http://h/api/v3/x?page=1&per_page=100>; rel="first"',
    );
    expect(
      linkHeader(
        new URL("http://h/x"),
        "http://h",
        { page: 1, perPage: 30 },
        false,
      ),
    ).toBeNull();
    expect(
      linkHeader(
        new URL("http://h/x"),
        "http://h",
        { page: 1, perPage: 30 },
        true,
      ),
    ).toContain('rel="next"');
    expect(() => paging(new URL("http://h/x?page=0"))).toThrow();
  });

  it("permissions follow the role", () => {
    expect(permissionsOf(null)).toEqual({
      admin: false,
      maintain: false,
      push: false,
      triage: false,
      pull: false,
    });
    expect(permissionsOf("triage")).toEqual({
      admin: false,
      maintain: false,
      push: false,
      triage: true,
      pull: true,
    });
    expect(permissionsOf("maintain")).toEqual({
      admin: false,
      maintain: true,
      push: true,
      triage: true,
      pull: true,
    });
  });
});
