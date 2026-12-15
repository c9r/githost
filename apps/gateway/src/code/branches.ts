// GitHub's branch list, one branch, and ref deletion over REST (`gh pr merge --delete-branch`
// sends `DELETE …/git/refs/heads%2F<branch>`). Built by plat-gh for code (code-lead reviews).
//
// Subrequests, besides authorize(): a list reads one page of refs from the Repo DO (protection
// from the policy authorize() already read); a deletion reads its ref and makes one ref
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
import { simpleUser } from "../api/shapes";
import { pushCheck } from "../policy";
import { ARCHIVE_PREFIX, keptOf, RESTORE_WINDOW_DAYS } from "../repo";
import type { KeptRow } from "../repo";
import { ZERO_ID } from "../wire";

const R = "/repos/:owner/:repo";
const HEADS = "refs/heads/";

const apiBase = (c: V3Ctx) =>
  `${c.origin}/api/v3/repos/${encodeURIComponent(routeRepo(c).owner)}/${encodeURIComponent(routeRepo(c).name)}`;
const isProtected = (c: V3Ctx, ref: string) =>
  c.policy !== null && protectionOf(c.policy, ref) !== null;
const branchOut = (c: V3Ctx, name: string, oid: string) => ({
  name,
  commit: { sha: oid, url: `${apiBase(c)}/commits/${oid}` },
  protected: isProtected(c, `refs/heads/${name}`),
});

/**
 * `GET /repos/{o}/{r}/branches`: by name, paged (`per_page` ≤ 100), one indexed read of a page
 * and its total. `protected=true|false` filters: the policy's patterns go with the read, which
 * scans at most REF_SCAN branches (x-githost-truncated: true when there were more).
 */
async function listBranches(c: V3Ctx): Promise<Response> {
  const p = paging(c.url);
  const want = c.url.searchParams.get("protected");
  const from = (p.page - 1) * p.perPage;
  const l = await c.repo.refsUnder({
    prefix: HEADS,
    limit: p.perPage,
    offset: from,
    desc: false,
    only:
      want === "true" || want === "false"
        ? { patterns: c.policy?.protected ?? [], protected: want === "true" }
        : null,
  });
  const res = pageResponse(
    c,
    p,
    l.refs.map((r) => branchOut(c, r.name.slice(HEADS.length), r.oid)),
    from + p.perPage < l.total,
    l.total,
  );
  if (l.truncated) res.headers.set("x-githost-truncated", "true");
  return res;
}

/** `GET /repos/{o}/{r}/branches/{branch}` (the branch may hold slashes). */
async function getBranch(c: V3Ctx): Promise<Response> {
  const name = param(c, "branch");
  const ref = await c.repo.ref(`${HEADS}${name}`);
  if (ref === null) return ghError(404, "Branch not found");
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
  const cur = await c.repo.ref(ref);
  if (cur === null) return ghError(422, "Reference does not exist");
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

const keptOut = (
  origin: string,
  r: KeptRow,
  k: { ref: string; at: number },
) => ({
  name: r.name,
  ref: k.ref,
  sha: r.oid,
  archived_at: new Date(k.at).toISOString(),
  expires_at: new Date(k.at + RESTORE_WINDOW_DAYS * 86_400_000).toISOString(),
  // What replaced it and who: the update's ref_log row (null if the log no longer has it).
  reason: r.by?.reason ?? null,
  archived_by:
    r.by === null
      ? null
      : simpleUser(origin, {
          login: r.by.agent,
          ...(r.by.agentId !== null ? { id: r.by.agentId } : {}),
          type: r.by.kind === "agent" ? "Bot" : "User",
          owner: r.by.owner,
        }),
});

/**
 * `GET /repos/{o}/{r}/archived-refs?ref=refs/heads/main`: the tips deletions and non-fast-forward
 * updates replaced, newest first, kept RESTORE_WINDOW_DAYS. Without `ref`, every kept tip. Paged by
 * `before` (the last name of the previous page) and `per_page`: one range of the refs key.
 */
async function listArchived(c: V3Ctx): Promise<Response> {
  if (c.url.searchParams.get("deleted") === "1") return listDeleted(c);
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
      ? [keptOut(c.url.origin, r, k)]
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
 * `GET /repos/{o}/{r}/archived-refs?deleted=1`: refs deleted within the window that are still gone,
 * newest deletion first, each with the tip its deletion kept. Paged by `before` (a ref log seq,
 * from the Link header); a page can hold fewer than `per_page` and still have a next.
 */
async function listDeleted(c: V3Ctx): Promise<Response> {
  const p = paging(c.url);
  const before = c.url.searchParams.get("before");
  const n = before === null ? null : Number(before);
  if (n !== null && !(Number.isSafeInteger(n) && n > 0))
    return ghError(422, "before must be the seq a previous page's Link gave");
  const page = await c.repo.deletedPage(n, p.perPage, Date.now());
  const items = page.items.flatMap((r) => {
    const k = keptOf(r.name);
    return k === null ? [] : [keptOut(c.url.origin, r, k)];
  });
  return ghJson(items, 200, {
    ...(page.next !== null
      ? {
          link: `<${c.url.origin}${c.url.pathname}?${new URLSearchParams({ deleted: "1", before: String(page.next), per_page: String(p.perPage) }).toString()}>; rel="next"`,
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
  const old = (await c.repo.ref(target))?.oid ?? ZERO_ID;
  if (old === kept.oid) return ghJson({ ref: target, sha: kept.oid });
  // Restoring elsewhere makes a new ref: over another existing one it would be a surprise.
  if (target !== k.ref && old !== ZERO_ID)
    return ghError(422, `${target} already exists`, {
      hint: "restore to a ref that doesn't exist yet",
    });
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
