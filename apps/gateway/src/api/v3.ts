// `/api/v3`: the one router for GitHub's REST shapes (MODEL.md §4). Every stream plugs in a
// module that exports `routes: Route[]`; this file matches the path, authenticates once, and for
// `/repos/{owner}/{repo}/...` calls authorize() once and checks the route's `action` with can()
// before the handler runs. Refusals are GitHub-shaped: `{message, documentation_url, status,
// hint?}`, and 404 for anything the caller can't read.
//
// Subrequests before the handler: 1 (repository routes: authorize(); others: the caller's
// credential, or none for anonymous calls). Handlers add a small fixed number of their own.

import { type Env, publicOrigin, registry, repoStub, sha256Hex } from "../env";
import type { Kind, Principal } from "../registry";
import type { Action } from "../auth/actions";
import { ACCEPTANCE_ORG, ANONYMOUS, authorize, decide, SITE_ADMIN, subjectOf } from "../auth/authorize";
import type { Decision, RepoPolicy, Subject } from "../auth/can";
import { credential } from "../auth/credentials";
import { routes as ciRoutes } from "../ci/api";
import { repoDoName } from "../ci/names";
import { searchApi } from "../search/api";
import type { SearchEnv } from "../search/seam";
import { routes as platformRoutes } from "./platform";

export type { Action } from "../auth/actions";

/**
 * What a route requires before its handler runs:
 * - an Action: a repository route (`/repos/:owner/:repo/...`); authorize() + can(action).
 * - "user": any authenticated caller (`GET /user`, ...).
 * - "public": no check here; anonymous callers reach the handler (it decides).
 */
export type Requirement = Action | "user" | "public";

export interface V3Ctx {
  env: Env;
  req: Request;
  url: URL;
  /** Origin URLs in responses are built from (PUBLIC_ORIGIN, or the request's). */
  origin: string;
  /** Path parameters, decoded. */
  params: Record<string, string>;
  /** Who is asking (ANONYMOUS when no credential). */
  subject: Subject;
  /** The caller as today's Registry knows it; null for anonymous callers. Goes with the Registry. */
  principal: Principal | null;
  /** Attribution: the name and kind events and the ref log record. */
  actor: { name: string; kind: Kind };
  /** Repository routes: the access table; null elsewhere. */
  policy: RepoPolicy | null;
  /** can() for this subject on this repository (repository routes; elsewhere, always 404). */
  can(action: Action, ref?: string): Decision;
  /** Repository routes: the Repo DO stub; undefined elsewhere. */
  repo: ReturnType<typeof repoStub>;
  /** Repository routes: `owner`, `name` as in the URL, and the Repo DO's name. */
  full: { owner: string; name: string; doName: string } | null;
}

export interface Route {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** `/repos/:owner/:repo/...`: `:name` segments become params. Matched in order. */
  pattern: string;
  action: Requirement;
  handler(ctx: V3Ctx): Promise<Response>;
}

export const DOCS = "https://docs.github.com/rest";

export class GhError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

/** Throw a GitHub-shaped error; the router answers it. */
export const ghFail = (status: number, message: string, extra?: Record<string, unknown>): never => {
  throw new GhError(status, message, extra);
};

export const ghJson = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", ...headers } });

export function ghError(status: number, message: string, extra: Record<string, unknown> = {}): Response {
  return ghJson({ message, documentation_url: DOCS, status: String(status), ...extra }, status);
}

/** A refusal from can(), GitHub-shaped (with our `hint`). */
export function refusal(d: Extract<Decision, { ok: false }>): Response {
  if (d.status === 404) return ghError(404, "Not Found");
  if (d.status === 401) return ghError(401, d.reason === "authentication required" ? "Requires authentication" : d.reason);
  return ghError(403, d.reason, d.hint ? { hint: d.hint } : {});
}

// ---- the route table ----

/** Search does its own authorization (search/api.ts); mounted here unchanged. */
const searchRoutes: Route[] = [
  { method: "GET", pattern: "/search/code", action: "public", handler: (c) => searchApi(c.req, c.env as SearchEnv, c.url) },
  { method: "GET", pattern: "/search/index/:repo", action: "public", handler: (c) => searchApi(c.req, c.env as SearchEnv, c.url) },
];

export const ROUTES: Route[] = [...platformRoutes, ...ciRoutes, ...searchRoutes];

/** Match `path` (after /api/v3, no trailing slash) to a route; `allowed` lists methods for a 405. */
export function matchRoute(routes: Route[], method: string, path: string): { route: Route; params: Record<string, string> } | { allowed: string[] } | null {
  const segs = path.split("/");
  const allowed: string[] = [];
  for (const route of routes) {
    const ps = route.pattern.split("/");
    if (ps.length !== segs.length) continue;
    const params: Record<string, string> = {};
    let ok = true;
    for (let i = 0; i < ps.length && ok; i++) {
      if (ps[i].startsWith(":")) {
        if (!segs[i]) ok = false;
        else
          try {
            params[ps[i].slice(1)] = decodeURIComponent(segs[i]);
          } catch {
            ok = false;
          }
      } else ok = ps[i] === segs[i];
    }
    if (!ok) continue;
    if (route.method === method || (method === "HEAD" && route.method === "GET")) return { route, params };
    if (!allowed.includes(route.method)) allowed.push(route.method);
  }
  return allowed.length ? { allowed } : null;
}

/** The caller, without a repository: one Registry call when a credential is presented. */
async function caller(env: Env, req: Request): Promise<{ subject: Subject; principal: Principal | null; bad: boolean }> {
  const cred = credential(req, env);
  if (cred === null) return { subject: ANONYMOUS, principal: null, bad: false };
  if (cred === "invalid") return { subject: ANONYMOUS, principal: null, bad: true };
  if (cred.kind === "admin") return { subject: SITE_ADMIN, principal: { name: "admin", kind: "admin", admin: true }, bad: false };
  const hash = await sha256Hex(cred.token);
  const p = cred.kind === "basic" ? await registry(env).byNameAndToken(cred.login, hash) : await registry(env).byToken(hash);
  return p ? { subject: subjectOf(p), principal: p, bad: false } : { subject: ANONYMOUS, principal: null, bad: true };
}

const crossSite = (req: Request, url: URL) => {
  const origin = req.headers.get("origin");
  return !(req.headers.get("content-type") ?? "").startsWith("application/json") || (origin !== null && origin !== url.origin);
};

const noRepo = (): Decision => ({ ok: false, status: 404, reason: "repository not found" });

/** Every /api/v3 path. */
export async function v3(req: Request, env: Env, url: URL): Promise<Response> {
  const path = url.pathname.slice("/api/v3".length).replace(/\/+$/, "") || "/";
  const m = matchRoute(ROUTES, req.method, path);
  if (!m) return ghError(404, "Not Found");
  if (!("route" in m)) return new Response(JSON.stringify({ message: `Method not allowed; use ${m.allowed.join(", ")}`, documentation_url: DOCS, status: "405" }), { status: 405, headers: { "content-type": "application/json; charset=utf-8", allow: m.allowed.join(", ") } });
  const { route, params } = m;
  try {
    const origin = publicOrigin(env, url);
    const write = req.method !== "GET" && req.method !== "HEAD";
    if (route.action === "public") {
      return await route.handler({ env, req, url, origin, params, subject: ANONYMOUS, principal: null, actor: { name: "", kind: "agent" }, policy: null, can: noRepo, repo: undefined as never, full: null });
    }
    // Cookie sessions write only with JSON from this origin (as /api/*).
    const viaCookie = (() => {
      const c = credential(req, env);
      return c !== null && c !== "invalid" && c.kind === "cookie";
    })();
    if (viaCookie && write && crossSite(req, url)) return ghError(403, "cross-site request refused");

    if (route.action === "user") {
      const who = await caller(env, req);
      if (who.bad) return ghError(401, "Bad credentials");
      if (!who.principal) return ghError(401, "Requires authentication");
      const p = who.principal;
      return await route.handler({ env, req, url, origin, params, subject: who.subject, principal: p, actor: { name: p.name, kind: p.kind }, policy: null, can: noRepo, repo: undefined as never, full: null });
    }

    // A repository route.
    const owner = params.owner;
    const name = params.repo;
    const doName = owner !== undefined && name !== undefined ? repoDoName(owner, name) : null;
    if (!doName) {
      // No such repository can exist; still tell bad credentials apart.
      const cred = credential(req, env);
      return cred === null ? ghError(401, "Requires authentication") : ghError(404, "Not Found");
    }
    const auth = await authorize(env, req, ACCEPTANCE_ORG, doName);
    if (auth.badCredentials) return ghError(401, "Bad credentials");
    const d = auth.can(route.action);
    if (!d.ok) return refusal(d);
    const principal: Principal | null =
      auth.subject.type === "Anonymous" ? null : { name: auth.actor.name, kind: auth.actor.kind, admin: auth.subject.siteAdmin };
    return await route.handler({
      env,
      req,
      url,
      origin,
      params,
      subject: auth.subject,
      principal,
      actor: auth.actor,
      policy: auth.policy,
      can: (action, ref) => decide(auth.subject, auth.policy, action, ref),
      repo: repoStub(env, doName),
      full: { owner: ACCEPTANCE_ORG, name: doName, doName },
    });
  } catch (e) {
    if (e instanceof GhError) return ghError(e.status, e.message, e.extra);
    console.error(e);
    return ghError(500, "internal error");
  }
}

// ---- pagination (GitHub's `page`/`per_page` and `Link`) ----

export interface Paging {
  page: number;
  perPage: number;
}

/** `page` (≥ 1) and `per_page` (1..100, default 30); 422 for anything else, as GitHub. */
export function paging(url: URL, def = 30): Paging {
  const num = (k: string, d: number) => {
    const v = url.searchParams.get(k);
    if (v === null || v === "") return d;
    const n = Number(v);
    return Number.isInteger(n) && n >= 1 ? n : ghFail(422, `${k} must be a positive integer`);
  };
  return { page: num("page", 1), perPage: Math.min(num("per_page", def), 100) };
}

/**
 * GitHub's `Link` header for a page: `prev`, `next`, `last` (when `total` is known) and `first`.
 * `more` says whether a next page exists when the total isn't known.
 */
export function linkHeader(url: URL, origin: string, p: Paging, more: boolean, total?: number): string | null {
  const last = total === undefined ? null : Math.max(1, Math.ceil(total / p.perPage));
  const at = (n: number) => {
    const u = new URL(url.pathname + url.search, origin);
    u.searchParams.set("per_page", String(p.perPage));
    u.searchParams.set("page", String(n));
    return `<${u.href}>`;
  };
  const out: string[] = [];
  if (p.page > 1) out.push(`${at(p.page - 1)}; rel="prev"`);
  if (last !== null ? p.page < last : more) out.push(`${at(p.page + 1)}; rel="next"`);
  if (last !== null && p.page < last) out.push(`${at(last)}; rel="last"`);
  if (p.page > 1) out.push(`${at(1)}; rel="first"`);
  return out.length ? out.join(", ") : null;
}

/** A JSON page with its Link header. */
export function pageResponse(c: Pick<V3Ctx, "url" | "origin">, p: Paging, items: unknown[], more: boolean, total?: number): Response {
  const link = linkHeader(c.url, c.origin, p, more, total);
  return ghJson(items, 200, link ? { link } : {});
}
