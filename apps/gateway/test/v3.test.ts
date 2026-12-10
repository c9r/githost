// The /api/v3 router's pure parts: route matching, every route's action, paging and Link.
import { describe, expect, it } from "vitest";
import { isAction } from "../src/auth/actions";
import { permissionsOf } from "../src/api/permissions";
import { linkHeader, matchRoute, paging, ROUTES } from "../src/api/v3";

describe("/api/v3 router", () => {
  it("every route names a known action, or user/public", () => {
    for (const r of ROUTES) expect(isAction(r.action) || r.action === "user" || r.action === "any" || r.action === "public", `${r.method} ${r.pattern}`).toBe(true);
    // Repository routes must be checked by can().
    for (const r of ROUTES) if (r.pattern.startsWith("/repos/:owner/:repo")) expect(isAction(r.action), r.pattern).toBe(true);
  });

  it("matches in order, decodes params, maps HEAD to GET, and reports allowed methods", () => {
    const m = matchRoute(ROUTES, "GET", "/repos/acceptance/a%20b");
    expect(m && "route" in m && m.params).toEqual({ owner: "acceptance", repo: "a b" });
    expect(matchRoute(ROUTES, "HEAD", "/user")).toMatchObject({ params: {} });
    expect(matchRoute(ROUTES, "DELETE", "/user")).toEqual({ allowed: ["GET", "PATCH"] });
    expect(matchRoute(ROUTES, "GET", "/no/such")).toBeNull();
    // ci's literal `public-key` comes before its `:secret_name`.
    const k = matchRoute(ROUTES, "GET", "/repos/o/r/actions/secrets/public-key");
    expect(k && "route" in k && k.params.secret_name).toBeUndefined();
  });

  it("a last `*name` segment captures the rest of the path (code's tags and releases)", () => {
    const t = matchRoute(ROUTES, "GET", "/repos/o/r/git/ref/tags/v1/rc%2F2");
    expect(t && "route" in t && t.params).toEqual({ owner: "o", repo: "r", rest: "v1/rc/2" });
    const e = matchRoute(ROUTES, "GET", "/repos/o/r/git/matching-refs/tags");
    expect(e && "route" in e && e.route.pattern).toBe("/repos/:owner/:repo/git/matching-refs/tags");
    expect(matchRoute(ROUTES, "POST", "/repos/o/r/forks")).toMatchObject({ params: { owner: "o", repo: "r" } });
    expect(matchRoute(ROUTES, "GET", "/repos/o/r/releases/latest")).toMatchObject({ route: { action: "contents:read" } });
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
    expect(linkHeader(new URL("http://h/x"), "http://h", { page: 1, perPage: 30 }, false)).toBeNull();
    expect(linkHeader(new URL("http://h/x"), "http://h", { page: 1, perPage: 30 }, true)).toContain('rel="next"');
    expect(() => paging(new URL("http://h/x?page=0"))).toThrow();
  });

  it("permissions follow the role", () => {
    expect(permissionsOf(null)).toEqual({ admin: false, maintain: false, push: false, triage: false, pull: false });
    expect(permissionsOf("triage")).toEqual({ admin: false, maintain: false, push: false, triage: true, pull: true });
    expect(permissionsOf("maintain")).toEqual({ admin: false, maintain: true, push: true, triage: true, pull: true });
  });
});
