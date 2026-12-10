// Platform's /api/v3 endpoints (MODEL.md §4): accounts, organizations, repositories and their
// access. GitHub's shapes (api/shapes.ts); our additions are extra fields only.
//
// Subrequests, after the router's authentication: at most 2 per handler (named on each).
import { csrf, HttpError } from "./http";
import { agentRoutes } from "./agents";
import { tokenRoutes } from "./tokens";
import { fullUser, repoShape } from "./shapes";
import { registry } from "../env";
import { ghFail, ghJson, type Route, type V3Ctx } from "./v3";

/** `GET /user`: the caller. No calls beyond authentication. */
async function getUser(c: V3Ctx): Promise<Response> {
  const s = c.subject;
  const a = c.auth?.account ?? null;
  return ghJson(
    fullUser(c.origin, {
      id: s.id || undefined,
      login: s.login,
      type: s.type === "Bot" ? "Bot" : "User",
      siteAdmin: s.siteAdmin,
      owner: s.owner,
      name: a?.name || null,
      bio: a?.bio || null,
      createdAt: a?.createdAt ?? null,
    }),
  );
}

/** Clone URL: acceptance repositories keep `/<name>.git` (the acceptance interface's URLs). */
const cloneUrl = (c: V3Ctx) => `${c.origin}${c.full!.handle === c.full!.name ? `/${c.full!.name}` : `/${c.full!.owner}/${c.full!.name}`}.git`;

/** `GET /repos/:owner/:repo`. Repo DO 2 (access table, summary) and the owner's Registry id, in parallel. */
async function getRepo(c: V3Ctx): Promise<Response> {
  const [info, sum, [owner]] = await Promise.all([c.repo.accessInfo(), c.repo.summary(), registry(c.env).accounts([c.full!.owner])]);
  if (!info) return ghFail(404, "Not Found");
  const d = c.can("metadata:read");
  return ghJson(
    repoShape(c.origin, {
      id: info.id,
      owner: { id: owner?.id, login: info.owner, type: info.ownerType },
      name: info.name,
      visibility: info.visibility,
      description: sum.description ?? null,
      defaultBranch: sum.head,
      createdAt: info.createdAt,
      updatedAt: sum.updatedAt ?? info.createdAt,
      pushedAt: sum.lastPush?.at ?? null,
      role: d.ok ? d.role : null,
      protected: info.protected,
      cloneUrl: cloneUrl(c),
    }),
  );
}

/**
 * Fine-grained tokens (ours; api/tokens.ts, plat-accounts): `/user/tokens[/:id]`,
 * `/users/:login/tokens[/:id]`. Authenticated by the router; no further calls here.
 */
async function tokens(c: V3Ctx): Promise<Response> {
  try {
    csrf(c.req, c.url, c.auth!);
    const parts = c.url.pathname.slice("/api/v3/".length).replace(/\/+$/, "").split("/").map(decodeURIComponent);
    return (await tokenRoutes(c.req, c.env, c.auth!, parts)) ?? ghFail(404, "Not Found");
  } catch (e) {
    if (e instanceof HttpError) return ghFail(e.status, e.message, e.extra);
    throw e;
  }
}

const R = "/repos/:owner/:repo";

export const routes: Route[] = [
  { method: "GET", pattern: "/user", action: "user", handler: getUser },
  { method: "GET", pattern: "/user/tokens", action: "user", handler: tokens },
  { method: "POST", pattern: "/user/tokens", action: "user", handler: tokens },
  { method: "DELETE", pattern: "/user/tokens/:id", action: "user", handler: tokens },
  { method: "GET", pattern: "/users/:login/tokens", action: "user", handler: tokens },
  { method: "POST", pattern: "/users/:login/tokens", action: "user", handler: tokens },
  { method: "DELETE", pattern: "/users/:login/tokens/:id", action: "user", handler: tokens },
  { method: "GET", pattern: R, action: "metadata:read", handler: getRepo },
  ...agentRoutes,
];
