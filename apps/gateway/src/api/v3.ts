// `/api/v3`: the one router for GitHub's REST shapes (MODEL.md §4). Every stream plugs in a
// module that exports `routes: Route[]`; this file matches the path, authenticates once, and for
// `/repos/{owner}/{repo}/...` calls authorize() once and checks the route's `action` with can()
// before the handler runs. Refusals are GitHub-shaped: `{message, documentation_url, status,
// hint?}`, and 404 for anything the caller can't read.
//
// Subrequests before the handler: repository routes, authorize()'s at most 3 DO calls in parallel;
// "user" routes, 1 (the caller's Account DO; none for the admin token); "public" routes, none.
// Handlers add a small fixed number of their own.

import { conditionalTag, ifNoneMatchHas, weakTag } from "./etag";
import { type Env, publicOrigin, repoStub, accountStubByLogin } from "../env";
import { scopedParts, USER_ENDPOINTS } from "../accounts/names";
import type { Kind, Principal } from "../directory/directory";
import {
  parseRepo,
  type RepoName,
  repoName,
  repoRef,
  storageKey,
} from "../accounts/names";
import type { Action } from "../auth/actions";
import {
  ANONYMOUS,
  type Authenticated,
  type Authorized,
  authenticate,
  authorize,
  decide,
} from "../auth/authorize";
import type { Route as CodeRoute } from "../v3mount";
import { routes as releasesRoutes } from "../releases/routes";
import { routes as forksRoutes } from "../forks/routes";
import { codeRoutes as codeReadRoutes } from "../code/v3";
import { strangerReads } from "../code/engine";
import { provenanceRoutes } from "../provenance/routes";
import {
  type ChainLink,
  type Decision,
  type FineGrainedOptIn,
  fineGrainedWrite,
  type RepoPolicy,
  type Subject,
} from "../auth/can";
import { credential } from "../auth/credentials";
import { routes as collabRoutes } from "../issues/v3";
import { routes as ciRoutes } from "../ci/api";
import { searchApi } from "../search/api";
import { routes as platformRoutes } from "./platform";
import { routes as hookRoutes } from "../hooks/api";
import { routes as invitationRoutes } from "./v3-invitations";
import { routes as decisionRoutes } from "./decisions";
import { routes as notificationRoutes } from "../events/notifications";
import { routes as messageRoutes } from "../events/messages";
import { routes as accountRoutes } from "./v3-accounts";
import { routes as planRoutes } from "./plan";
import { v3Routes as protectionRoutes } from "../pulls/protection";
import { branchRoutes } from "../code/branches";
import { fileRoutes } from "../code/files";
import { routes as orgRoutes } from "./v3-orgs";
import { routes as repoRoutes } from "./v3-repos";
import { routes as overlapRoutes } from "./v3-overlaps";
import { routes as pushHookRoutes } from "./v3-pushhooks";
import { routes as watchRoutes } from "./v3-watches";
import { routes as pushRoutes } from "./v3-push";
import { routes as muteRoutes } from "./v3-mutes";
import { routes as runnerRoutes } from "../runners/runners-routes";
import { routes as sessionRoutes } from "../runners/sessions-routes";
import { routes as budgetRoutes } from "../runners/budget-routes";
import { routes as reachRoutes } from "../runners/reach-routes";
import { routes as rateRoutes } from "./ratelimit";
import {
  type MeterCtx,
  metered,
  RateLimited,
  rateHeaders,
} from "../auth/meter";
import { bestEffort } from "../search/seam";
import { isNamed, statusOf } from "../crossed";

export type { Action } from "../auth/actions";

/**
 * What a route requires before its handler runs:
 * - an Action: a repository route (`/repos/:owner/:repo/...`); authorize() + can(action).
 * - "user": any authenticated caller (`GET /user`, ...).
 * - "any": authenticated when a credential is presented (a bad one: 401), anonymous otherwise.
 * - "public": no check here; anonymous callers reach the handler (it decides).
 */
export type Requirement = Action | "user" | "any" | "public";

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
  /** The caller in the old principal shape (name, kind, admin); null for anonymous callers. */
  principal: Principal | null;
  /** authenticate()'s whole answer (account profile, session, cookie); null on "public" routes. */
  auth: Authenticated | null;
  /** Attribution: the name and kind events and the ref log record. */
  actor: {
    name: string;
    kind: Kind;
    id?: number;
    owner?: string | null;
    ownerId?: number | null;
    ownerType?: "User" | "Bot" | "Organization" | null;
    chain?: ChainLink[];
  };
  /** Repository routes: the access table; null elsewhere. */
  policy: RepoPolicy | null;
  /** can() for this subject on this repository (repository routes; elsewhere, always 404). */
  can(action: Action, ref?: string): Decision;
  /** Repository routes: the Repo DO stub; undefined elsewhere. */
  repo: ReturnType<typeof repoStub>;
  /** Repository routes: the repository's names (owner, name, full, handle); undefined elsewhere (read them with routeRepo). */
  full: RepoName | undefined;
  /** Repository routes: the storage key, `r<id>` (R2 prefixes, the engine, the index); undefined elsewhere. */
  key: string | undefined;
}

export interface Route {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /**
   * `/repos/:owner/:repo/...`: `:name` segments become params; a `*name` segment captures a run of
   * segments: the rest of the path when last (may be empty), else up to the literal segments after
   * it (at least one). Matched in order.
   */
  pattern: string;
  action: Requirement;
  /**
   * "user"/"any" writes: fine-grained tokens are refused (fineGrainedWrite) unless the route opts
   * in here: "create-repository" (GitHub's rule), or "own-inbox" (the caller's own notifications'
   * read state); a new route is refused by default.
   */
  fineGrained?: FineGrainedOptIn;
  /** The answer reports the caller's role, so authorize() asks the owner fresh (Want.fresh). */
  fresh?: boolean;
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
export const ghFail = (
  status: number,
  message: string,
  extra?: Record<string, unknown>,
): never => {
  throw new GhError(status, message, extra);
};

export const noContent = () => new Response(null, { status: 204 });

/** A request's JSON object body; GitHub's 400s for anything else. An empty body is `{}`. */
export async function ghBody(req: Request): Promise<Record<string, unknown>> {
  const text = await req.text();
  if (text.trim() === "") return {};
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return ghFail(400, "Problems parsing JSON");
  }
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : ghFail(400, "Body should be a JSON object");
}

export const ghJson = (
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });

export function ghError(
  status: number,
  message: string,
  extra: Record<string, unknown> = {},
): Response {
  return ghJson(
    { message, documentation_url: DOCS, status: String(status), ...extra },
    status,
  );
}

/** A refusal from can(), GitHub-shaped (with our `hint`). */
export function refusal(d: Extract<Decision, { ok: false }>): Response {
  if (d.status === 404) return ghError(404, "Not Found");
  if (d.status === 401)
    return ghError(
      401,
      d.reason === "authentication required"
        ? "Requires authentication"
        : d.reason,
    );
  return ghError(403, d.reason, d.hint === undefined ? {} : { hint: d.hint });
}

// ---- the route table ----

/** Search does its own authorization (search/api.ts); mounted here unchanged. */
const searchRoutes: Route[] = [
  {
    method: "GET",
    pattern: "/search/code",
    action: "public",
    handler: (c) => searchApi(c.req, c.env, c.url),
  },
  {
    method: "GET",
    pattern: "/search/index/:repo",
    action: "public",
    handler: (c) => searchApi(c.req, c.env, c.url),
  },
  {
    method: "GET",
    pattern: "/search/index/:owner/:name",
    action: "public",
    handler: (c) => searchApi(c.req, c.env, c.url),
  },
  ...["repositories", "commits", "issues"].map((k): Route => ({
    method: "GET",
    pattern: `/search/${k}`,
    action: "public",
    handler: (c) => searchApi(c.req, c.env, c.url),
  })),
  {
    method: "POST",
    pattern: "/search/reindex",
    action: "public",
    handler: (c) => searchApi(c.req, c.env, c.url),
  },
];

/**
 * Code's tables (releases, tags, forks) keep the context they were written against
 * (v3mount.ts's CodeCtx: `repo` is the RepoRef with its storage key, `stub` the Repo DO, `can`
 * a boolean); the router has already checked the route's action when the handler runs.
 */
function codeRoutes(table: CodeRoute[]): Route[] {
  return table.map((r) => ({
    method: r.method as Route["method"],
    pattern: r.pattern,
    action: r.action as Action,
    handler: (c: V3Ctx) => {
      const p = c.policy!;
      const auth = c.auth as Authorized;
      const repo = repoRef(repoName(p.owner, p.name), p.id);
      const principal: Principal = {
        name: auth.actor.name,
        kind: auth.actor.kind,
        admin: auth.subject.siteAdmin,
      };
      // A stranger's by-commit code reads come from the engine cache (code/engine.ts).
      return strangerReads(auth.subject.type === "Anonymous", () =>
        r.handler({
          env: c.env,
          req: c.req,
          url: c.url,
          params: c.params,
          principal,
          auth,
          repo,
          stub: c.repo,
          can: (action: string, ref?: string) =>
            auth.can(action as Action, ref).ok,
        }),
      );
    },
  }));
}

export const ROUTES: Route[] = [
  ...rateRoutes,
  ...platformRoutes,
  ...sessionRoutes,
  ...budgetRoutes,
  ...reachRoutes,
  ...accountRoutes,
  ...runnerRoutes,
  ...planRoutes,
  ...orgRoutes,
  ...repoRoutes,
  ...overlapRoutes,
  ...pushHookRoutes,
  ...watchRoutes,
  ...pushRoutes,
  ...muteRoutes,
  ...hookRoutes,
  ...invitationRoutes,
  ...decisionRoutes,
  ...notificationRoutes,
  ...messageRoutes,
  ...ciRoutes,
  ...searchRoutes,
  ...codeRoutes(releasesRoutes),
  ...codeRoutes(forksRoutes),
  // Issues, labels, milestones, assignees and pull requests (issues/v3.ts).
  ...collabRoutes,
  // Branch protection rules (pulls/protection.ts): `branches/*rest/protection`, before the branches.
  ...protectionRoutes,
  // Branches and ref deletion (code/branches.ts).
  ...branchRoutes,
  ...fileRoutes,
  // Provenance: one commit's, and attaching sessions (provenance/routes.ts).
  ...codeRoutes(provenanceRoutes),
  // Code reads: contents, git trees and blobs, commits, compare, archives, blame (code/v3.ts).
  ...codeRoutes(codeReadRoutes),
];

/** Match `path` (after /api/v3, no trailing slash) to a route; `allowed` lists methods for a 405. */
export function matchRoute(
  routes: Route[],
  method: string,
  path: string,
):
  | { route: Route; params: Record<string, string> }
  | { allowed: string[] }
  | null {
  const segs = path.split("/");
  const allowed: string[] = [];
  const decode = (s: string): string | undefined => {
    try {
      return decodeURIComponent(s);
    } catch {
      return undefined;
    }
  };
  for (const route of routes) {
    const ps = route.pattern.split("/");
    // A segment `*name` captures a run of segments, slashes and all: as the last segment, the rest
    // of the path (may be empty); before literal segments (`branches/*branch/protection`), what
    // lies between them (at least one segment).
    const w = ps.findIndex((p) => p.startsWith("*"));
    const tail = w < 0 ? 0 : ps.length - 1 - w;
    if (
      w < 0
        ? ps.length !== segs.length
        : segs.length < ps.length - (tail > 0 ? 0 : 1)
    )
      continue;
    const params: Record<string, string> = {};
    let ok = true;
    // Pattern segment i lines up with path segment at(i): before the wildcard from the start,
    // after it from the end.
    const at = (i: number) =>
      w >= 0 && i > w ? segs.length - (ps.length - i) : i;
    for (const [i, p] of ps.entries()) {
      if (!ok) break;
      const seg = segs[at(i)];
      if (i === w) {
        const v = decode(segs.slice(w, segs.length - tail).join("/"));
        if (v === undefined || (tail > 0 && v === "")) ok = false;
        else params[p.slice(1)] = v;
      } else if (p.startsWith(":")) {
        // An empty segment (`//`) fills no parameter.
        const v = seg === undefined || seg === "" ? undefined : decode(seg);
        if (v === undefined) ok = false;
        else params[p.slice(1)] = v;
      } else ok = p === seg;
    }
    if (!ok) continue;
    if (
      route.method === method ||
      (method === "HEAD" && route.method === "GET")
    )
      return { route, params };
    if (!allowed.includes(route.method)) allowed.push(route.method);
  }
  return allowed.length > 0 ? { allowed } : null;
}

/** The path after `/api/v3`, without a trailing slash; `/` for the root. */
const v3Path = (url: URL): string => {
  const p = url.pathname.slice("/api/v3".length).replace(/\/+$/, "");
  return p === "" ? "/" : p;
};

/**
 * A cookie caller's write that a browser may have sent for another site: not JSON (a form can't
 * send it without a preflight), or from another origin. Bearer callers aren't at risk: a page can't
 * make a browser attach their token.
 */
export const crossSite = (req: Request, url: URL) => {
  const origin = req.headers.get("origin");
  return (
    !(req.headers.get("content-type") ?? "").startsWith("application/json") ||
    (origin !== null && origin !== url.origin)
  );
};

const noRepo = (): Decision => ({
  ok: false,
  status: 404,
  reason: "repository not found",
});

export { routeRepo } from "./route-repo";

const publicCtx = (
  c: Pick<V3Ctx, "env" | "req" | "url" | "origin" | "params">,
): V3Ctx => ({
  ...c,
  subject: ANONYMOUS,
  principal: null,
  auth: null,
  actor: { name: "", kind: "agent" },
  policy: null,
  can: noRepo,
  repo: undefined as never,
  full: undefined,
  key: undefined,
});

/** Every /api/v3 path; GETs answer conditionally (`conditionalize`); HEAD is GET without the body. */
export async function v3(req: Request, env: Env, url: URL): Promise<Response> {
  const head = req.method === "HEAD";
  const r = head
    ? new Request(req.url, { method: "GET", headers: req.headers })
    : req;
  const path = v3Path(url);
  // Rate limits (docs/api/rate-limits.md "Rate limits"): a conditional request is charged 0 now, and 1 below
  // if it answers 200; GET /rate_limit is free; writes count toward the secondary limit.
  const conditionalReq =
    r.headers.has("if-none-match") || r.headers.has("if-modified-since");
  const write = r.method !== "GET";
  const meter = {
    resource: "core" as const,
    cost: conditionalReq || path === "/rate_limit" ? 0 : 1,
    write,
    conditional: conditionalReq,
  };
  return metered(meter, async (m) => {
    const res = await dispatch(r, env, url);
    const out = r.method === "GET" ? await conditionalize(r, res) : res;
    if (conditionalReq && out.status === 200 && path !== "/rate_limit")
      await chargeAfter(env, m);
    const h = new Headers(out.headers);
    for (const [k, v] of Object.entries(rateHeaders(m))) h.set(k, v);
    return new Response(head ? null : out.body, {
      status: out.status,
      statusText: out.statusText,
      headers: h,
    });
  });
}

/**
 * A conditional request that answered 200 after all: its 1, charged after the response with
 * one call (to the DO that verified it), made now so this request's subrequests count it. The
 * headers show it already.
 */
export async function chargeAfter(env: Env, m: MeterCtx): Promise<void> {
  const w = m.who;
  if (w === undefined || m.rate === undefined || m.rate.refused !== undefined)
    return;
  let p: Promise<unknown> | undefined;
  if (w.kind === "account")
    p = accountStubByLogin(env, w.login).chargeLate(
      w.tokenId,
      m.meter.resource,
      1,
    );
  else if (w.kind === "job")
    p = repoStub(env, w.repo).chargeJobLate(w.job, m.meter.resource, 1);
  if (p === undefined) return;
  const b = m.rate[m.meter.resource];
  m.rate = {
    ...m.rate,
    [m.meter.resource]: {
      ...b,
      used: b.used + 1,
      remaining: Math.max(0, b.remaining - 1),
    },
  };
  const pending = bestEffort(p);
  if (pending !== null) await pending;
}

// ---- conditional requests (docs/api/v3.md, "Conditional requests") ----

/** What a conditional answer carries: caching stays private to the caller who was authorized. */
const CACHE_HEADERS = {
  "cache-control": "private, max-age=60, s-maxage=60",
  vary: "Accept, Authorization, Cookie",
};

/** Whether `If-None-Match` names `tag` (weak comparison; `*` matches anything). */
function noneMatch(req: Request, tag: string): boolean {
  return ifNoneMatchHas(req.headers.get("if-none-match"), tag);
}

/**
 * `Last-Modified` for a change at `ms`, or null while that second is still running: a later
 * change in the same second would share the date, and `If-Modified-Since` would hide it.
 */
export function lastModified(
  ms: number | null,
  now = Date.now(),
): string | null {
  if (
    ms === null ||
    !Number.isFinite(ms) ||
    Math.floor(ms / 1000) >= Math.floor(now / 1000)
  )
    return null;
  return new Date(ms).toUTCString();
}

/** Whether the client's copy is current: `If-None-Match` decides when sent, else `If-Modified-Since`. */
function fresh(req: Request, tag: string, modified: string | null): boolean {
  if (req.headers.has("if-none-match")) return noneMatch(req, tag);
  const since = Date.parse(req.headers.get("if-modified-since") ?? "");
  return (
    modified !== null && !Number.isNaN(since) && Date.parse(modified) <= since
  );
}

/** 304 with the validator and caching headers, no body. */
function notModified(tag: string, extra: Headers): Response {
  const h = new Headers(CACHE_HEADERS);
  h.set("etag", tag);
  for (const k of ["last-modified", "x-poll-interval", "link"]) {
    // Our own answer's headers: none of these is ever set empty.
    const v = extra.get(k);
    if (v !== null) h.set(k, v);
  }
  return new Response(null, { status: 304, headers: h });
}

/**
 * A GET's 200 JSON answer gets a weak ETag over its body, and a matching `If-None-Match` gets
 * 304 instead. Authorization has already run (the 304 is the caller's own answer), and the body
 * is already built: no subrequests. Answers that set their own ETag (`conditional`) pass through.
 */
async function conditionalize(req: Request, res: Response): Promise<Response> {
  if (
    res.status !== 200 ||
    res.headers.has("etag") ||
    !/^application\/json/.test(res.headers.get("content-type") ?? "")
  )
    return res;
  const body = await res.arrayBuffer();
  const tag = await weakTag(body);
  if (fresh(req, tag, res.headers.get("last-modified")))
    return notModified(tag, res.headers);
  const h = new Headers(res.headers);
  h.set("etag", tag);
  for (const [k, v] of Object.entries(CACHE_HEADERS)) h.set(k, v);
  return new Response(body, { status: 200, headers: h });
}

/**
 * For routes whose answer is fixed by a version they read first (a feed seq, an updated_at):
 * the validator for that version, as seen by this caller at this URL, and the 304 when the
 * client already has it (`If-None-Match`, or `If-Modified-Since` against `changedAt`). Call it
 * before the expensive calls; on null, build the answer and add `headers`. No subrequests.
 *
 *   const v = await c.repo.stateVersion();               // a call the handler makes anyway
 *   const cond = await conditional(c, v);
 *   if (cond.notModified) return cond.notModified;
 *   const res = ghJson(await build());
 *   for (const [k, val] of Object.entries(cond.headers)) res.headers.set(k, val);
 *   return res;
 */
export async function conditional(
  c: Pick<V3Ctx, "req" | "url" | "subject">,
  version: string | number,
  changedAt: number | null = null,
  extra: Record<string, string> = {},
): Promise<{ notModified: Response | null; headers: Record<string, string> }> {
  const tag = await conditionalTag(
    c.subject.login,
    `${c.url.pathname}${c.url.search}`,
    version,
  );
  const lm = lastModified(changedAt);
  const headers: Record<string, string> = {
    ...CACHE_HEADERS,
    etag: tag,
    ...(lm === null ? {} : { "last-modified": lm }),
    ...extra,
  };
  if (c.req.method !== "GET" || !fresh(c.req, tag, lm))
    return { notModified: null, headers };
  return { notModified: notModified(tag, new Headers(headers)), headers };
}

/** A "user" route's context, from one authenticate() answer (/api/graphql's createRepository). */
export function userContext(
  base: Pick<V3Ctx, "env" | "req" | "url" | "origin" | "params">,
  a: Authenticated,
): V3Ctx {
  return {
    ...publicCtx(base),
    subject: a.subject,
    principal: a.principal,
    auth: a,
    actor: a.actor,
  };
}

/**
 * A repository route's context, from one authorize() answer. Also used by /api/graphql
 * (api/graphql/dispatch.ts), which calls the same route handlers in process.
 */
export function repoContext(
  base: Pick<V3Ctx, "env" | "req" | "url" | "origin" | "params">,
  auth: Authorized,
  rn: RepoName,
): V3Ctx {
  return {
    ...base,
    subject: auth.subject,
    principal: auth.principal,
    auth,
    actor: auth.actor,
    policy: auth.policy,
    can: (action, ref) => decide(auth.subject, auth.policy, action, ref),
    repo: repoStub(base.env, rn.full),
    full: rn,
    key: auth.policy === null ? undefined : storageKey(auth.policy.id),
  };
}

/**
 * An owned agent named literally, `/users/acme/reviewer[/…]`, as `/users/acme%2Freviewer[/…]` (the
 * form a client that encodes the login sends). Not where the second segment is one of the
 * `/users/{u}/…` endpoints, which no agent may be named (accounts/names.ts USER_ENDPOINTS).
 */
export function scopedUserPath(path: string): string {
  const m = /^\/users\/([^/]+)\/([^/]+)(\/.*)?$/.exec(path);
  if (m === null) return path;
  const [, owner, name, rest] = m;
  if (owner === undefined || name === undefined) return path;
  if (USER_ENDPOINTS.has(name.toLowerCase())) return path;
  if (scopedParts(`${owner}/${name}`) === null) return path;
  return `/users/${owner}%2F${name}${rest ?? ""}`;
}

async function dispatch(req: Request, env: Env, url: URL): Promise<Response> {
  const path = scopedUserPath(v3Path(url));
  const m = matchRoute(ROUTES, req.method, path);
  // No route: still the caller's request, charged and answered with its rate headers (1 call).
  if (m === null || !("route" in m)) {
    try {
      await authenticate(env, req);
    } catch (e) {
      if (e instanceof RateLimited)
        return ghJson(
          {
            message: e.message,
            documentation_url: e.documentationUrl,
            status: String(e.status),
          },
          e.status,
        );
      throw e;
    }
  }
  if (m === null) return ghError(404, "Not Found");
  if (!("route" in m))
    return new Response(
      JSON.stringify({
        message: `Method not allowed; use ${m.allowed.join(", ")}`,
        documentation_url: DOCS,
        status: "405",
      }),
      {
        status: 405,
        headers: {
          "content-type": "application/json; charset=utf-8",
          allow: m.allowed.join(", "),
        },
      },
    );
  const { route, params } = m;
  try {
    const base = { env, req, url, origin: publicOrigin(env, url), params };
    if (route.action === "public") return await route.handler(publicCtx(base));
    const write = req.method !== "GET" && req.method !== "HEAD";

    if (route.action === "user" || route.action === "any") {
      // One Account DO call (none for the admin token or an anonymous caller).
      const a = await authenticate(env, req);
      if (a.badCredentials) return ghError(401, "Bad credentials");
      if (a.principal === null)
        return route.action === "any"
          ? await route.handler(publicCtx(base))
          : ghError(401, "Requires authentication");
      if (a.viaCookie && write && crossSite(req, url))
        return ghError(403, "cross-site request refused");
      // Account- and org-level writes: decided here once, for every route (no subrequests).
      const refused =
        write && a.subject.token !== null
          ? fineGrainedWrite(a.subject.token, route.fineGrained)
          : null;
      if (refused !== null) return ghError(403, refused);
      return await route.handler({
        ...publicCtx(base),
        subject: a.subject,
        principal: a.principal,
        auth: a,
        actor: a.actor,
      });
    }

    // A repository route: authorize() (2 DO calls, a 3rd only to re-ask a refusal), then can(action).
    const rn =
      params.owner !== undefined && params.repo !== undefined
        ? parseRepo(`${params.owner}/${params.repo}`)
        : undefined;
    if (rn === undefined)
      return credential(req, env) === undefined
        ? ghError(401, "Requires authentication")
        : ghError(404, "Not Found");
    const auth = await authorize(env, req, rn, {
      action: route.action,
      ...(route.fresh !== undefined ? { fresh: route.fresh } : {}),
    });
    if (auth.badCredentials) return ghError(401, "Bad credentials");
    if (auth.viaCookie && write && crossSite(req, url))
      return ghError(403, "cross-site request refused");
    const d = auth.can(route.action);
    if (!d.ok) return refusal(d);
    return await route.handler(repoContext(base, auth, rn));
  } catch (e) {
    if (e instanceof GhError) return ghError(e.status, e.message, e.extra);
    if (e instanceof RateLimited)
      return ghJson(
        {
          message: e.message,
          documentation_url: e.documentationUrl,
          status: String(e.status),
        },
        e.status,
      );
    // A Repo store's refusal a method let escape: by name, since it crossed the stub without its class.
    if (isNamed(e, "StoreError") || isNamed(e, "NotFound")) {
      const status = statusOf(e);
      if (status !== undefined) return ghError(status, e.message);
    }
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
    return Number.isInteger(n) && n >= 1
      ? n
      : ghFail(422, `${k} must be a positive integer`);
  };
  return { page: num("page", 1), perPage: Math.min(num("per_page", def), 100) };
}

/**
 * GitHub's `Link` header for a page: `prev`, `next`, `last` (when `total` is known) and `first`.
 * `more` says whether a next page exists when the total isn't known.
 */
export function linkHeader(
  url: URL,
  origin: string,
  p: Paging,
  more: boolean,
  total?: number,
): string | null {
  const last =
    total === undefined ? null : Math.max(1, Math.ceil(total / p.perPage));
  const at = (n: number) => {
    const u = new URL(url.pathname + url.search, origin);
    u.searchParams.set("per_page", String(p.perPage));
    u.searchParams.set("page", String(n));
    return `<${u.href}>`;
  };
  const out: string[] = [];
  if (p.page > 1) out.push(`${at(p.page - 1)}; rel="prev"`);
  if (last !== null ? p.page < last : more)
    out.push(`${at(p.page + 1)}; rel="next"`);
  if (last !== null && p.page < last) out.push(`${at(last)}; rel="last"`);
  if (p.page > 1) out.push(`${at(1)}; rel="first"`);
  return out.length > 0 ? out.join(", ") : null;
}

/**
 * Paging for a list read by key from SQL (a login, a slug): `after`, the last key of the page
 * before (the Link's next carries it), or GitHub's `page`, which skips `offset` rows.
 */
export interface KeyPaging extends Paging {
  after: string;
  offset: number;
}

export function keyPaging(url: URL, def = 30): KeyPaging {
  const p = paging(url, def);
  const after = url.searchParams.get("after") ?? "";
  return { ...p, after, offset: after === "" ? (p.page - 1) * p.perPage : 0 };
}

/**
 * The page from `rows`, read perPage + 1 past the cursor: the page, and the key the next page
 * starts after (null: this is the last).
 */
export function keyPage<T>(
  rows: T[],
  p: KeyPaging,
  key: (row: T) => string,
): { page: T[]; next: string | null } {
  const page = rows.slice(0, p.perPage);
  const last = page.at(-1);
  return {
    page,
    next: rows.length > p.perPage && last !== undefined ? key(last) : null,
  };
}

/**
 * A key-paged list's JSON page with its Link header: asked by `page`, GitHub's page links; asked
 * `after` a key, next continues after `next` and first starts over.
 */
export function keyPageResponse(
  c: Pick<V3Ctx, "url" | "origin">,
  p: KeyPaging,
  items: unknown[],
  next: string | null,
  total?: number,
): Response {
  if (p.after === "") return pageResponse(c, p, items, next !== null, total);
  const at = (after: string | null) => {
    const u = new URL(c.url.pathname + c.url.search, c.origin);
    u.searchParams.set("per_page", String(p.perPage));
    u.searchParams.delete("page");
    if (after === null) u.searchParams.delete("after");
    else u.searchParams.set("after", after);
    return `<${u.href}>`;
  };
  const link = [
    ...(next !== null ? [`${at(next)}; rel="next"`] : []),
    `${at(null)}; rel="first"`,
  ].join(", ");
  return ghJson(items, 200, {
    link,
    ...(total === undefined ? {} : { "x-total-count": String(total) }),
  });
}

/** A JSON page with its Link header. */
export function pageResponse(
  c: Pick<V3Ctx, "url" | "origin">,
  p: Paging,
  items: unknown[],
  more: boolean,
  total?: number,
): Response {
  const link = linkHeader(c.url, c.origin, p, more, total);
  // x-total-count (githost's addition, as issues/http.ts page()): the list's size when known,
  // so a page can say "128 members" without reading every page.
  return ghJson(items, 200, {
    ...(link === null ? {} : { link }),
    ...(total === undefined ? {} : { "x-total-count": String(total) }),
  });
}
