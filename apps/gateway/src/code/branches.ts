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
  ghBody,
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
import { ARCHIVE_PREFIX, RESTORE_WINDOW_DAYS } from "../repo";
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

/** A kept tip's name: refs/archive/<ref without refs/>/<yyyymmddThhmmssZ>[-n]. */
const KEPT = /^refs\/archive\/(.+)\/(\d{8}T\d{6}Z)(?:-\d+)?$/;

/** The ref a kept tip was, and when it was replaced (ms), or null for a name that isn't one. */
function keptOf(name: string): { ref: string; at: number } | null {
  const m = KEPT.exec(name);
  if (m === null) return null;
  const [, ref, t] = m as unknown as [string, string, string];
  const at = Date.UTC(
    Number(t.slice(0, 4)),
    Number(t.slice(4, 6)) - 1,
    Number(t.slice(6, 8)),
    Number(t.slice(9, 11)),
    Number(t.slice(11, 13)),
    Number(t.slice(13, 15)),
  );
  return { ref: `refs/${ref}`, at };
}

const keptOut = (
  name: string,
  oid: string,
  k: { ref: string; at: number },
) => ({
  name,
  ref: k.ref,
  sha: oid,
  archived_at: new Date(k.at).toISOString(),
  expires_at: new Date(k.at + RESTORE_WINDOW_DAYS * 86_400_000).toISOString(),
});

/**
 * `GET /repos/{o}/{r}/archived-refs?ref=refs/heads/main`: the tips deletions and non-fast-forward
 * updates replaced, newest first, kept RESTORE_WINDOW_DAYS. Without `ref`, every kept tip. Paged by
 * `before` (the last name of the previous page) and `per_page`: one range of the refs key.
 */
async function listArchived(c: V3Ctx): Promise<Response> {
  const ref = c.url.searchParams.get("ref");
  if (ref !== null && !/^refs\/(heads|tags)\/./.test(ref))
    return ghError(
      422,
      "ref must be a branch or tag: refs/heads/<branch> or refs/tags/<tag>",
    );
  const prefix =
    ref === null
      ? ARCHIVE_PREFIX
      : ARCHIVE_PREFIX + ref.slice("refs/".length) + "/";
  const p = paging(c.url);
  const rows = await c.repo.archivedPage(
    prefix,
    c.url.searchParams.get("before"),
    p.perPage,
  );
  // A branch named like another's kept tips (main/x under main) shares the prefix: keep this ref's own.
  const items = rows.flatMap((r) => {
    const k = keptOf(r.name);
    return k !== null && (ref === null || k.ref === ref)
      ? [keptOut(r.name, r.oid, k)]
      : [];
  });
  const last = rows.at(-1);
  return ghJson(items, 200, {
    ...(rows.length === p.perPage && last !== undefined
      ? {
          link: `<${c.url.origin}${c.url.pathname}?${new URLSearchParams({ ...(ref === null ? {} : { ref }), before: last.name, per_page: String(p.perPage) }).toString()}>; rel="next"`,
        }
      : {}),
  });
}

/**
 * `POST /repos/{o}/{r}/archived-refs/restore` with `{archive, ref?}`: put a kept tip back, at the
 * ref it was (or `ref`, a new branch, say). A ref update like any push: the caller must be able to
 * push that ref now (pushCheck: contents:write, ref scopes, protection), and the tip it replaces is
 * kept in turn. Over a tip on a branch whose protection refuses force pushes, it's refused: restore
 * to a new branch instead. 200 `{ref, sha}`; 404 for a name that isn't kept (or has expired).
 */
async function restoreArchived(c: V3Ctx): Promise<Response> {
  const b = await ghBody(c.req);
  const archive = b["archive"];
  if (typeof archive !== "string")
    return ghError(422, "archive must name a kept tip (refs/archive/…)");
  const k = keptOf(archive);
  if (k === null) return ghError(404, "No such kept tip");
  const target = b["ref"] === undefined ? k.ref : b["ref"];
  if (typeof target !== "string" || !/^refs\/(heads|tags)\/./.test(target))
    return ghError(
      422,
      "ref must be a branch or tag: refs/heads/<branch> or refs/tags/<tag>",
    );
  const [kept] = await c.repo.archivedPage(archive, null, 1);
  if (kept === undefined || kept.name !== archive)
    return ghError(404, "No such kept tip");
  const s = await c.repo.state();
  const old = s.refs.find((r) => r.name === target)?.oid ?? ZERO_ID;
  if (old === kept.oid) return ghJson({ ref: target, sha: kept.oid });
  const d = pushCheck(
    { ref: target, new: kept.oid, old },
    c.auth as Authorized,
    undefined,
  );
  if (d.error !== null) return ghError(403, d.error);
  const rule = c.policy === null ? null : protectionOf(c.policy, target);
  if (
    old !== ZERO_ID &&
    rule !== null &&
    !rule.forcePushes &&
    d.bypass === null
  )
    return ghError(
      422,
      "restoring over this branch's tip is a force push, which its protection rule refuses",
      { hint: "restore to a new branch (ref), then open a pull request" },
    );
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
        ref: target,
        old,
        new: kept.oid,
        peeled: kept.peeled,
        reason: d.bypass !== null ? ("bypass" as const) : ("restore" as const),
      },
    ],
    true,
    undefined,
    undefined,
    { admin: (c.auth as Authorized).role() === "admin", adminOnly: null },
  );
  if (r !== undefined && r.error !== null) return ghError(409, r.error);
  return ghJson({ ref: target, sha: kept.oid });
}

export const branchRoutes: Route[] = [
  {
    method: "GET",
    pattern: `${R}/archived-refs`,
    action: "contents:read",
    handler: listArchived,
  },
  {
    method: "POST",
    pattern: `${R}/archived-refs/restore`,
    action: "contents:write",
    handler: restoreArchived,
  },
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
