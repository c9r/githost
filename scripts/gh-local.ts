// gh's local instance (docs/api/gh.md, "gh"): a Worker of a serve's own (`pnpm acceptance:serve`,
// `pnpm serve:system`), never deployed, in the same Miniflare as the Workers it serves
// (scripts/workers.ts, ghLocalWorker). Miniflare routes only the two hosts below to it; every other
// request goes straight to the Worker that takes the port's requests.
//
// GitHub's CLI treats the host name `github.localhost` as a development GitHub: with
// GH_HOST=github.localhost it sends REST to http://api.github.localhost/ (at the root), GraphQL to
// http://api.github.localhost/graphql, and git to http://github.localhost/<owner>/<repo>.git. With
// HTTP_PROXY pointing at serve's $PORT (Go and git proxy *.localhost names other than `localhost`
// itself), those arrive in absolute form, which workerd takes with the URL whole, and become the
// paths production serves:
//   http://api.github.localhost/graphql…  → /api/graphql…
//   http://api.github.localhost/<path>    → /api/v3/<path>
//   http://github.localhost/<path>        → /<path>
// This is only a path rewrite to the same gateway, over a service binding (on the split system,
// /api/* goes to api and the rest to web, as Miniflare's routes send them from the port). Production has no such
// Worker: there gh runs with GH_HOST=<host> and reaches https://<host>/api/v3 and /api/graphql,
// which the gateway serves directly; nothing in the gateway knows about this mapping.
//
// ghLocalWorker (scripts/workers.ts) turns this file into the Worker's module by stripping its types (node:module), so it
// imports nothing.

interface Fetcher {
  fetch(req: Request): Promise<Response>;
}

/**
 * The Worker that takes the port's requests, and on the split system api and auth, by service
 * binding: a binding skips Miniflare's routes, so each Worker an apex route reaches is named here.
 * AUTH_PATTERNS is auth's apex patterns (routes.ts PUBLIC_PATTERNS), as JSON.
 */
interface Env {
  GATEWAY: Fetcher;
  API: Fetcher | undefined;
  AUTH: Fetcher | undefined;
  AUTH_PATTERNS: string | undefined;
}

/** Whether `path` falls under a Cloudflare route path `pattern` (`*` matches anything). */
export function patternMatches(pattern: string, path: string): boolean {
  const parts = pattern.split("*");
  if (parts.length === 1) return path === pattern;
  let at = 0;
  for (const [i, part] of parts.entries()) {
    if (i === 0) {
      if (!path.startsWith(part)) return false;
      at = part.length;
    } else if (i === parts.length - 1) {
      return path.length - part.length >= at && path.endsWith(part);
    } else {
      const found = path.indexOf(part, at);
      if (found < 0) return false;
      at = found + part.length;
    }
  }
  return true;
}

/** Which binding takes `path`: api's /api, auth's apex patterns, else the port's Worker. */
function bindingOf(path: string, env: Env): Fetcher {
  if ((path === "/api" || path.startsWith("/api/")) && env.API !== undefined)
    return env.API;
  if (env.AUTH !== undefined && env.AUTH_PATTERNS !== undefined) {
    const patterns: unknown = JSON.parse(env.AUTH_PATTERNS);
    if (
      Array.isArray(patterns) &&
      patterns.some((p) => typeof p === "string" && patternMatches(p, path))
    )
      return env.AUTH;
  }
  return env.GATEWAY;
}

const GH_LOCAL = "github.localhost";

/** The gateway's path for a request to gh's local hosts, or undefined to refuse it. */
export function ghLocalPath(url: string): string | undefined {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return undefined;
  }
  if (
    u.protocol !== "http:" ||
    u.username !== "" ||
    u.password !== "" ||
    (u.port !== "" && u.port !== "80")
  )
    return undefined;
  const rest = u.pathname + u.search;
  if (u.hostname === GH_LOCAL) return rest;
  if (u.hostname !== `api.${GH_LOCAL}`) return undefined;
  if (u.pathname === "/graphql" || u.pathname.startsWith("/graphql/"))
    return `/api${rest}`;
  return `/api/v3${rest === "/" ? "" : rest}`;
}

export default {
  fetch(req: Request, env: Env): Promise<Response> | Response {
    const path = ghLocalPath(req.url);
    if (path === undefined) {
      console.log(`gh-local refused: ${req.method} ${req.url}`);
      return new Response(
        "serve proxies only http://github.localhost and http://api.github.localhost\n",
        { status: 403, headers: { "content-type": "text/plain" } },
      );
    }
    return bindingOf(path, env).fetch(new Request(new URL(path, req.url), req));
  },
};
