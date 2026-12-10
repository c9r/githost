// Platform's /api/v3 endpoints (MODEL.md §4): accounts, organizations, repositories and their
// access. GitHub's shapes (api/shapes.ts); our additions are extra fields only.
//
// Subrequests, after the router's one: at most 2 per handler (named on each).
import { registry } from "../env";
import { ACCEPTANCE_ORG } from "../auth/authorize";
import { fullUser, repoShape } from "./shapes";
import { ghFail, ghJson, type Route, type V3Ctx } from "./v3";

const acceptanceOrg = { login: ACCEPTANCE_ORG, type: "Organization" as const };

/** `GET /user`: the caller. No calls beyond authentication. */
async function getUser(c: V3Ctx): Promise<Response> {
  const s = c.subject;
  return ghJson(
    fullUser(c.origin, {
      id: s.id || undefined,
      login: s.login,
      type: s.type === "Bot" ? "Bot" : "User",
      siteAdmin: s.siteAdmin,
      owner: s.owner,
    }),
  );
}

/** `GET /repos/:owner/:repo`. Registry 1 (created, protected), Repo DO 1 (summary). */
async function getRepo(c: V3Ctx): Promise<Response> {
  const [info, sum] = await Promise.all([registry(c.env).repoInfo(c.full!.doName), c.repo.summary()]);
  if (!info) return ghFail(404, "Not Found");
  const d = c.can("metadata:read");
  return ghJson(
    repoShape(c.origin, {
      owner: acceptanceOrg,
      name: c.full!.name,
      visibility: c.policy?.visibility ?? "private",
      defaultBranch: sum.head,
      createdAt: info.createdAt,
      updatedAt: sum.updatedAt ?? info.createdAt,
      pushedAt: sum.lastPush?.at ?? null,
      role: d.ok ? d.role : null,
      protected: info.protected,
      cloneUrl: `${c.origin}/${c.full!.name}.git`,
    }),
  );
}

const R = "/repos/:owner/:repo";

export const routes: Route[] = [
  { method: "GET", pattern: "/user", action: "user", handler: getUser },
  { method: "GET", pattern: R, action: "metadata:read", handler: getRepo },
];
