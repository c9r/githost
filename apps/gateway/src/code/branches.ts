// GitHub's branch list, one branch, and ref deletion over REST (`gh pr merge --delete-branch`
// sends `DELETE …/git/refs/heads%2F<branch>`). Built by plat-gh for code (code-lead reviews).
//
// Subrequests, besides authorize(): the lists read the Repo DO's state once (refs, protection
// from the policy authorize() already read); a deletion reads the state once and makes one ref
// update, through the Repo DO's update(): the same compare-and-swap, acceptance log, events
// and CI triggers as a git push that deletes the ref. Permission is the git push's: pushCheck()
// (contents:write on that ref, with deletion's protection rules).
import { protectionOf } from "../auth/can";
import type { Authorized } from "../auth/authorize";
import {
  ghError,
  ghJson,
  paging,
  pageResponse,
  routeRepo,
  type Route,
  type V3Ctx,
} from "../api/v3";
import { param } from "../api/param";
import { pushCheck } from "../policy";
import { ZERO_ID } from "../wire";

const R = "/repos/:owner/:repo";

const apiBase = (c: V3Ctx) =>
  `${c.origin}/api/v3/repos/${encodeURIComponent(routeRepo(c).owner)}/${encodeURIComponent(routeRepo(c).name)}`;
const isProtected = (c: V3Ctx, ref: string) =>
  c.policy !== null && protectionOf(c.policy, ref) !== null;
const branchOut = (c: V3Ctx, name: string, oid: string) => ({
  name,
  commit: { sha: oid, url: `${apiBase(c)}/commits/${oid}` },
  protected: isProtected(c, `refs/heads/${name}`),
});

/** `GET /repos/{o}/{r}/branches`: by name, paged (`per_page` ≤ 100); `protected=true|false` filters. */
async function listBranches(c: V3Ctx): Promise<Response> {
  const p = paging(c.url);
  const s = await c.repo.state();
  const want = c.url.searchParams.get("protected");
  const all = s.refs
    .filter((r) => r.name.startsWith("refs/heads/"))
    .map((r) => branchOut(c, r.name.slice("refs/heads/".length), r.oid))
    .filter((b) =>
      want === "true" ? b.protected : want === "false" ? !b.protected : true,
    )
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const from = (p.page - 1) * p.perPage;
  return pageResponse(
    c,
    p,
    all.slice(from, from + p.perPage),
    from + p.perPage < all.length,
    all.length,
  );
}

/** `GET /repos/{o}/{r}/branches/{branch}` (the branch may hold slashes). */
async function getBranch(c: V3Ctx): Promise<Response> {
  const name = param(c, "branch");
  const s = await c.repo.state();
  const ref = s.refs.find((r) => r.name === `refs/heads/${name}`);
  if (ref === undefined) return ghError(404, "Branch not found");
  const self = `${apiBase(c)}/branches/${encodeURIComponent(name)}`;
  return ghJson({
    ...branchOut(c, name, ref.oid),
    _links: {
      self,
      html: `${c.origin}/${routeRepo(c).owner}/${routeRepo(c).name}/tree/${name.split("/").map(encodeURIComponent).join("/")}`,
    },
    protection_url: `${self}/protection`,
  });
}

/**
 * `DELETE /repos/{o}/{r}/git/refs/{ref}`, `{ref}` as `heads/<branch>` or `tags/<tag>`, its
 * slashes plain or encoded (gh sends `heads%2F<branch>`). 204; 422 "Reference does not exist";
 * 422 "Cannot delete this protected branch"; 403 for a ref the caller may not push.
 */
async function deleteRef(c: V3Ctx): Promise<Response> {
  const rest = param(c, "ref").replace(/^refs\//, "");
  if (!/^(heads|tags)\/./.test(rest))
    return ghError(422, "Reference does not exist");
  const ref = `refs/${rest}`;
  const s = await c.repo.state();
  const cur = s.refs.find((r) => r.name === ref);
  if (cur === undefined) return ghError(422, "Reference does not exist");
  const d = pushCheck({ ref, new: ZERO_ID }, c.auth as Authorized, undefined);
  // GitHub's message for a protected branch; our reason (which rule, what to do) as the hint.
  // A ref outside the caller's reach (a writer scoped to other refs) is a permission refusal: 403.
  if (d.error !== null)
    return isProtected(c, ref)
      ? ghError(422, "Cannot delete this protected branch", { hint: d.error })
      : ghError(403, d.error);
  const full = routeRepo(c);
  const [r] = await c.repo.update(
    {
      repo: full.handle,
      name: c.actor.name,
      kind: c.actor.kind,
      ...(c.actor.id !== undefined ? { id: c.actor.id } : {}),
    },
    [
      {
        ref,
        old: cur.oid,
        new: ZERO_ID,
        peeled: null,
        ...(d.bypass !== null ? { reason: "bypass" as const } : {}),
      },
    ],
    true,
    undefined,
    undefined,
    // Push hooks judge the deletion as they would git's.
    // A deletion changes no paths, so the hooks' admin rule never applies here.
    { admin: (c.auth as Authorized).role() === "admin", adminOnly: null },
  );
  if (r !== undefined && r.error !== null) return ghError(422, r.error);
  return new Response(null, { status: 204 });
}

export const branchRoutes: Route[] = [
  {
    method: "GET",
    pattern: `${R}/branches`,
    action: "contents:read",
    handler: listBranches,
  },
  {
    method: "GET",
    pattern: `${R}/branches/*branch`,
    action: "contents:read",
    handler: getBranch,
  },
  {
    method: "DELETE",
    pattern: `${R}/git/refs/*ref`,
    action: "contents:write",
    handler: deleteRef,
  },
];
