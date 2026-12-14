// Platform's /api/v3 endpoints (MODEL.md §4): accounts, organizations, repositories and their
// access. GitHub's shapes (api/shapes.ts); our additions are extra fields only.
//
// Subrequests, after the router's authentication: at most 2 per handler (named on each).
import { repoNow } from "./v3-repos";
import { csrf, HttpError } from "./http";
import { agentRoutes } from "./agents";
import { tokenRoutes } from "./tokens";
import { fullUser, textOrNull } from "./shapes";
import { ghFail, ghJson, type Route, type V3Ctx } from "./v3";

/** `GET /user`: the caller. No calls beyond authentication. */
async function getUser(c: V3Ctx): Promise<Response> {
  const s = c.subject;
  const a = c.auth?.account ?? null;
  return ghJson(
    fullUser(c.origin, {
      id: s.id ?? undefined,
      login: s.login,
      type: s.type === "Bot" ? "Bot" : "User",
      siteAdmin: s.siteAdmin,
      owner: s.owner,
      ownerType: s.ownerType ?? null,
      name: a === null ? null : textOrNull(a.name),
      bio: a === null ? null : textOrNull(a.bio),
      createdAt: a?.createdAt ?? null,
    }),
  );
}

/** `GET /repos/:owner/:repo` (api/v3-repos.ts repoNow: the Repo DO, 2 calls). */
async function getRepo(c: V3Ctx): Promise<Response> {
  return ghJson(await repoNow(c));
}

/**
 * Fine-grained tokens (ours; api/tokens.ts, plat-accounts): `/user/tokens[/:id]`,
 * `/users/:login/tokens[/:id]`. Authenticated by the router; no further calls here.
 */
async function tokens(c: V3Ctx): Promise<Response> {
  try {
    csrf(c.req, c.url, c.auth!);
    // `/users/:login/…` from the matched route's params: an owned agent's login (`owner/name`)
    // arrives encoded or literal (api/v3.ts scopedUserPath), one segment either way.
    const login = c.params.login;
    const id = c.params.id;
    const parts =
      login !== undefined
        ? ["users", login, "tokens", ...(id !== undefined ? [id] : [])]
        : c.url.pathname
            .slice("/api/v3/".length)
            .replace(/\/+$/, "")
            .split("/")
            .map(decodeURIComponent);
    return (
      (await tokenRoutes(c.req, c.env, c.auth!, parts)) ??
      ghFail(404, "Not Found")
    );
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
  {
    method: "DELETE",
    pattern: "/user/tokens/:id",
    action: "user",
    handler: tokens,
  },
  {
    method: "GET",
    pattern: "/users/:login/tokens",
    action: "user",
    handler: tokens,
  },
  {
    method: "POST",
    pattern: "/users/:login/tokens",
    action: "user",
    handler: tokens,
  },
  {
    method: "DELETE",
    pattern: "/users/:login/tokens/:id",
    action: "user",
    handler: tokens,
  },
  {
    method: "GET",
    pattern: R,
    action: "metadata:read",
    fresh: true,
    handler: getRepo,
  },
  ...agentRoutes,
];
