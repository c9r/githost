// Temporary mount for GitHub v3-shaped endpoints under /api/v3, until platform's router
// (apps/gateway/src/api/v3.ts, projects/platform/MODEL.md §4) lands. Each stream's module exports
// `routes: Route[]`; add the table to TABLES. When the real router lands, the tables move to it
// unchanged and this file goes: `ctx` here is a subset of the router's.
//
// Auth: platform's authorize() (≤3 parallel DO calls) and can(action, ref?). Repositories are
// `owner/name`; handlers get the resolved `RepoRef` (its storage key `r<id>` for R2 and the engine,
// its `handle` for events, its `full` name for the Repo DO and URLs).

import type { Action } from "./auth/actions";
import { type Authorized, authorize } from "./auth/authorize";
import { parseRepo, type RepoRef, repoName, repoRef } from "./accounts/names";
import { type Env, repoStub } from "./env";
import type { Principal } from "./registry";
import { routes as releasesRoutes } from "./releases/routes";
import { routes as forksRoutes } from "./forks/routes";

/** Where v3 mounts; the one line to change if platform moves it. */
export const V3_BASE = "/api/v3";

export interface V3Ctx {
  env: Env;
  req: Request;
  url: URL;
  /** Pattern parameters, decoded; `*name` captures the rest of the path (may be empty). */
  params: Record<string, string>;
  /** The caller as today's code names it (attribution: `auth.actor`). */
  principal: Principal;
  /** platform's authorize() result: subject, policy and can() with reasons. */
  auth: Authorized;
  /** The repository: `full` (owner/name), `handle` (events, index), `key` (R2 and engine: r<id>). */
  repo: RepoRef;
  stub: ReturnType<typeof repoStub>;
  can(action: string, ref?: string): boolean;
}

export interface Route {
  method: string;
  /** e.g. `/repos/:owner/:repo/contents/*path` (relative to V3_BASE). */
  pattern: string;
  /** Platform's permission action, checked before the handler runs. */
  action: string;
  handler(ctx: V3Ctx): Promise<Response>;
}

const TABLES: Route[][] = [releasesRoutes, forksRoutes];

/** GitHub-shaped error. */
export class V3Error extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}
export const v3fail = (status: number, message: string, extra?: Record<string, unknown>): never => {
  throw new V3Error(status, message, extra);
};

export function v3json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", ...headers } });
}

const DOCS = "https://docs.github.com/rest";
/** A GitHub-shaped error response (for handlers that return rather than throw). */
export const ghError = (status: number, message: string, extra: Record<string, unknown> = {}) => v3json(errorBody(message, extra), status);
const errorBody = (message: string, extra: Record<string, unknown> = {}) => ({ message, documentation_url: DOCS, ...extra });

function compile(pattern: string): { re: RegExp; names: string[] } {
  const names: string[] = [];
  const src = pattern
    .split("/")
    .map((seg) => {
      if (seg.startsWith(":")) {
        names.push(seg.slice(1));
        return "([^/]+)";
      }
      if (seg.startsWith("*")) {
        names.push(seg.slice(1));
        return "?(.*)";
      }
      return seg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    })
    .join("/");
  return { re: new RegExp(`^${src}/?$`), names };
}

const compiled = new Map<string, ReturnType<typeof compile>>();

function match(method: string, path: string): { route: Route; params: Record<string, string> } | null {
  for (const table of TABLES)
    for (const route of table) {
      if (route.method !== method && !(method === "HEAD" && route.method === "GET")) continue;
      let c = compiled.get(route.pattern);
      if (!c) compiled.set(route.pattern, (c = compile(route.pattern)));
      const m = c.re.exec(path);
      if (!m) continue;
      const params: Record<string, string> = {};
      c.names.forEach((n, i) => {
        params[n] = decodeURIComponent(m[i + 1] ?? "");
      });
      return { route, params };
    }
  return null;
}

/** Handles `/api/v3/*` if a table matches; null to fall through. */
export async function v3(req: Request, env: Env, url: URL): Promise<Response | null> {
  if (!url.pathname.startsWith(V3_BASE + "/")) return null;
  const hit = match(req.method, url.pathname.slice(V3_BASE.length));
  if (!hit) return null;
  try {
    const rn = hit.params.owner && hit.params.repo ? parseRepo(`${hit.params.owner}/${hit.params.repo}`) : null;
    if (!rn) return v3json(errorBody("Not Found"), 404);
    // One authorize() per request (MODEL.md §2): ≤3 parallel DO calls.
    const auth = await authorize(env, req, rn);
    if (auth.badCredentials) return v3json(errorBody("Bad credentials"), 401);
    const read = auth.can("metadata:read");
    if (!read.ok) return v3json(errorBody(read.status === 401 ? "Requires authentication" : "Not Found"), read.status === 401 ? 401 : 404);
    if (auth.viaCookie && req.method !== "GET" && req.method !== "HEAD") {
      const origin = req.headers.get("origin");
      if (origin && origin !== url.origin) return v3json(errorBody("cross-site request refused"), 403);
    }
    const d = auth.can(hit.route.action as Action);
    if (!d.ok) return v3json(errorBody(d.reason, d.hint ? { hint: d.hint } : {}), d.status);
    if (!auth.policy) return v3json(errorBody("Not Found"), 404);
    const repo = repoRef(repoName(auth.policy.owner, auth.policy.name), auth.policy.id);
    const principal: Principal = { name: auth.actor.name, kind: auth.actor.kind, admin: auth.subject.siteAdmin };
    const can = (action: string, ref?: string) => auth.can(action as Action, ref).ok;
    return await hit.route.handler({ env, req, url, params: hit.params, principal, auth, repo, stub: repoStub(env, repo.full), can });
  } catch (e) {
    if (e instanceof V3Error) return v3json(errorBody(e.message, e.extra), e.status);
    throw e;
  }
}
