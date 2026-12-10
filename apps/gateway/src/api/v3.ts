// `/api/v3`: GitHub REST shapes (MODEL.md §4). A minimal router for platform's first modules
// (hooks, notifications); the plat-api worker replaces it with the general one, which keeps
// the `Route` shape: each module exports `routes`, and the router checks `action` first.

import { type Env, json, publicOrigin, registry, repoStub, validRepoName } from "../env";
import type { Access, Principal } from "../registry";
import { routes as hookRoutes } from "../hooks/api";
import { routes as notificationRoutes } from "../events/notifications";

export type Action = "hooks:admin" | "metadata:read" | "notifications";

export interface V3Ctx {
  env: Env;
  req: Request;
  url: URL;
  origin: string;
  params: Record<string, string>;
  subject: Principal;
  /** Repository routes only. */
  repo?: { name: string; owner: string; short: string; access: Access; stub: ReturnType<typeof repoStub> };
}

export interface Route {
  method: string;
  pattern: string;
  action: Action;
  handler(ctx: V3Ctx): Promise<Response>;
}

export class GhError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export const ghFail = (status: number, message: string): never => {
  throw new GhError(status, message);
};

const DOCS = "https://docs.github.com/rest";

export const ghJson = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", ...headers } });

const ROUTES: Route[] = [...hookRoutes, ...notificationRoutes];

function match(pattern: string, path: string): Record<string, string> | null {
  const ps = pattern.split("/");
  const xs = path.split("/");
  if (ps.length !== xs.length) return null;
  const out: Record<string, string> = {};
  for (let i = 0; i < ps.length; i++) {
    if (ps[i].startsWith(":")) {
      if (!xs[i]) return null;
      out[ps[i].slice(1)] = decodeURIComponent(xs[i]);
    } else if (ps[i] !== xs[i]) return null;
  }
  return out;
}

/** Today's repositories are one name; on /api/v3 they are `acceptance/<name>` (MODEL.md §1). */
export function repoName(owner: string, name: string): string | null {
  return owner.toLowerCase() === "acceptance" && validRepoName(name) ? name : null;
}

/** Until `can()` lands: hooks need an administrator or an unscoped writer. */
function allowed(action: Action, access: Access, p: Principal): boolean {
  if (action === "metadata:read" || action === "notifications") return !!access.role;
  if (action === "hooks:admin") return p.admin || access.role === "admin" || (access.role === "writer" && !access.refs);
  return false;
}

export async function v3(req: Request, env: Env, url: URL, p: Principal): Promise<Response> {
  const path = url.pathname.slice("/api/v3".length) || "/";
  try {
    for (const r of ROUTES) {
      if (r.method !== req.method) continue;
      const params = match(r.pattern, path);
      if (!params) continue;
      const ctx: V3Ctx = { env, req, url, origin: publicOrigin(env, url), params, subject: p };
      if (params.owner !== undefined && params.repo !== undefined) {
        const name = repoName(params.owner, params.repo);
        if (!name) ghFail(404, "Not Found");
        const access = await registry(env).access(name!, p);
        if (!access.exists || !access.role || !allowed(r.action, access, p)) ghFail(404, "Not Found");
        ctx.repo = { name: name!, owner: params.owner, short: params.repo, access, stub: repoStub(env, name!) };
      }
      return await r.handler(ctx);
    }
    return ghJson({ message: "Not Found", documentation_url: DOCS }, 404);
  } catch (e) {
    if (e instanceof GhError) return ghJson({ message: e.message, documentation_url: DOCS }, e.status);
    throw e;
  }
}

/** `per_page` (≤ 100, default 30) and a page `Link` header, GitHub's way. */
export function perPage(url: URL, def = 30): number {
  const n = Number(url.searchParams.get("per_page") ?? def);
  return Number.isInteger(n) && n > 0 ? Math.min(n, 100) : def;
}

export function linkNext(url: URL, key: string, value: string): Record<string, string> {
  const next = new URL(url);
  next.searchParams.set(key, value);
  return { link: `<${next.href}>; rel="next"` };
}

export { json };
