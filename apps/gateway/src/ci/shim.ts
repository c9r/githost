// Mounts CI's `routes` at /api/v3 with today's authentication and grants, until platform's
// router (api/v3.ts: `authorize` once, `can(action)`, then the handler) is on main. Then this
// file goes and index.ts's one line for it with it.
//
// Today's grants map onto the actions as platform's table will: readers get *:read, writers
// and administrators get *:write too. Subrequests: Registry 2 (who, and their grant).

import { authenticate } from "../api";
import { type Env, registry } from "../env";
import { ApiError, type CiAction, errorResponse, matchRoute } from "./api";
import { repoDoName } from "./names";
import { repoStub } from "../env";

const READ: CiAction[] = ["checks:read", "actions:read"];

/** A response for /api/v3 paths CI serves, or null for every other path. */
export async function ciV3(req: Request, env: Env, url: URL): Promise<Response | null> {
  const m = matchRoute(req.method, url.pathname.slice("/api/v3".length));
  if (!m) return null;
  if (!("route" in m)) return errorResponse(405, `Method not allowed; use ${m.allowed.join(", ")}`);
  const { route, params } = m;
  try {
    const a = await authenticate(req, env);
    if (!a) return errorResponse(401, "Requires authentication");
    if (a.viaCookie && req.method !== "GET" && req.method !== "HEAD") {
      const origin = req.headers.get("origin");
      if (!(req.headers.get("content-type") ?? "").startsWith("application/json") || (origin && origin !== url.origin))
        return errorResponse(403, "cross-site request refused");
    }
    const doName = repoDoName(params.owner, params.repo);
    if (!doName) return errorResponse(404, "Not Found");
    const access = await registry(env).access(doName, a.p);
    if (!access.exists || !access.role) return errorResponse(404, "Not Found");
    const write = access.role === "writer" || access.role === "admin";
    if (!READ.includes(route.action) && !write) return errorResponse(403, "Resource not accessible by integration: this needs write access to the repository");
    const subject = { login: a.p.name, type: a.p.kind === "agent" ? "Bot" : "User" };
    return await route.handler({ env, req, url, params, subject, repo: repoStub(env, doName) });
  } catch (e) {
    if (e instanceof ApiError) return errorResponse(e.status, e.message);
    console.error(e);
    return errorResponse(500, "internal error");
  }
}
