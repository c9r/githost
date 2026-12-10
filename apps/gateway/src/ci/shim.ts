// Mounts CI's `routes` at /api/v3 behind authorize() and can(action), until platform's
// router (api/v3.ts) is on main. Then this file goes and index.ts's one line for it with it.
// Subrequests: authorize()'s 3 parallel DO calls.

import { parseRepo } from "../accounts/names";
import { authorize } from "../auth/authorize";
import type { Env } from "../env";
import { ApiError, errorResponse, matchRoute } from "./api";
import { repoDoName } from "./names";
import { repoStub } from "../env";

/** A response for /api/v3 paths CI serves, or null for every other path. */
export async function ciV3(req: Request, env: Env, url: URL): Promise<Response | null> {
  const m = matchRoute(req.method, url.pathname.slice("/api/v3".length));
  if (!m) return null;
  if (!("route" in m)) return errorResponse(405, `Method not allowed; use ${m.allowed.join(", ")}`);
  const { route, params } = m;
  try {
    const doName = repoDoName(params.owner, params.repo);
    const rn = doName && parseRepo(doName);
    if (!rn) return errorResponse(404, "Not Found");
    const a = await authorize(env, req, rn);
    if (a.badCredentials) return errorResponse(401, "Bad credentials");
    if (a.viaCookie && req.method !== "GET" && req.method !== "HEAD") {
      const origin = req.headers.get("origin");
      if (!(req.headers.get("content-type") ?? "").startsWith("application/json") || (origin && origin !== url.origin))
        return errorResponse(403, "cross-site request refused");
    }
    const d = a.can(route.action);
    if (!d.ok) {
      if (d.status === 401) return errorResponse(401, "Requires authentication");
      if (d.status === 404) return errorResponse(404, "Not Found");
      return errorResponse(403, `Resource not accessible by integration: ${d.reason}`);
    }
    const subject = { login: a.subject.login, type: a.subject.type };
    return await route.handler({ env, req, url, params, subject, repo: repoStub(env, rn.full) });
  } catch (e) {
    if (e instanceof ApiError) return errorResponse(e.status, e.message);
    console.error(e);
    return errorResponse(500, "internal error");
  }
}
