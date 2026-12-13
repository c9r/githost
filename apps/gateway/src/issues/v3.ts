// Collab's issues and pull requests in platform's /api/v3 router (api/v3.ts): the same handlers
// as /api/repos/:repo/… (api.ts dispatches those), with the router's context mapped onto
// CollabCtx. The router has run authorize() and can(route.action) before a handler runs.
import { association, refScopes, roleOf } from "../auth/can";
import { repoHtmlUrl, repoName, repoRef } from "../accounts/names";
import { teamsOf } from "../pulls/owners";
import { kindOf } from "../auth/authorize";
import { conditional, GhError, type Route, type V3Ctx } from "../api/v3";
import type { Kind } from "../registry";
import { matchesAny } from "../patterns";
import { pullRoutes } from "../pulls/routes";
import { ApiError, type CollabCtx, type Route as CollabRoute } from "./http";
import { issueRoutes } from "./routes";

/** The router's context as the handlers know it. */
export function collabCtxV3(c: V3Ctx): CollabCtx {
  const p = c.policy!;
  const ref = repoRef(repoName(p.owner, p.name), p.id);
  const enc = (s: string) => encodeURIComponent(s);
  let collab: Promise<{ login: string; kind: Kind }[]> | null = null;
  return {
    env: c.env,
    req: c.req,
    url: c.url,
    params: c.params,
    node: { id: p.id, owner: p.owner, name: p.name },
    repo: ref.handle,
    key: c.key ?? ref.key,
    stub: c.repo,
    actor: {
      repo: ref.handle,
      name: c.actor.name,
      kind: c.actor.kind,
      ...(c.actor.id !== undefined ? { id: c.actor.id } : {}),
      owner: c.actor.owner ?? null,
      ownerId: c.actor.ownerId ?? null,
      ownerType: c.actor.ownerType ?? null,
      ...(c.actor.chain !== undefined && c.actor.chain.length > 0
        ? { chain: c.actor.chain }
        : {}),
    },
    admin: c.subject.siteAdmin,
    actorId: c.subject.id === 0 ? null : c.subject.id,
    can: (action, r) => c.can(action, r).ok,
    decide: (action, r) => c.can(action, r),
    teams: teamsOf(c.subject, p.owner),
    isProtected: (r) => matchesAny(r, p.protected ?? []),
    association: () => association(c.subject, p),
    // The answer depends on the caller's access too (the viewer block, gate's code owners): their
    // role, ref scopes, token limits and teams join the Repo DO's version.
    conditional: (version) =>
      conditional(
        c,
        `${version}\n${JSON.stringify([roleOf(c.subject, p), refScopes(c.subject, p), c.subject.token, teamsOf(c.subject, p.owner)])}`,
      ),
    collaborators: () =>
      (collab ??= c.repo.accessInfo().then((i) => {
        // The repository's direct collaborators (bounded: accessInfo lists at most 500).
        const out = (i?.collaborators ?? []).map((g) => ({
          login: g.login,
          kind: kindOf(g.type),
        }));
        const me = c.actor.name;
        if (
          me !== "" &&
          !out.some((x) => x.login.toLowerCase() === me.toLowerCase())
        )
          out.push({ login: me, kind: c.actor.kind });
        return out;
      })),
    apiBase: `${c.origin}/api/v3/repos/${enc(p.owner)}/${enc(p.name)}`,
    htmlBase: repoHtmlUrl(c.origin, p),
    origin: c.origin,
  };
}

const mount = (r: CollabRoute): Route => ({
  method: r.method as Route["method"],
  pattern: `/repos/:owner/:repo${r.pattern}`,
  action: r.action,
  async handler(c) {
    try {
      return await r.handler(collabCtxV3(c));
    } catch (e) {
      // The handlers' GitHub-shaped errors, answered by the router.
      if (e instanceof ApiError)
        throw new GhError(e.status, e.message, e.extra);
      throw e;
    }
  },
});

/** Issues, labels, milestones, assignees and pull requests, for the router's table. */
export const routes: Route[] = [...pullRoutes, ...issueRoutes].map(mount);
