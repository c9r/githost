// Deleted repositories (@githost/rest/deleted; docs/api/repositories.md), githost's own routes:
// GitHub has these on its settings pages only.
// - `GET /user/deleted-repos`, `GET /orgs/:org/deleted-repos`: those still restorable, for the
//   owner, or an organization's owners.
// - `POST /deleted-repos/:id/restore`: one live again. By id: its name is hidden while it's deleted.
// - `DELETE /deleted-repos/:id`: gone for good, by an owner signed in. The Repo decides, on the
//   caller's own seal.
// Subrequests: the caller (CALLER_CALLS), then rest's (its BOUNDS).
import { HttpError } from "@githost/lib/http-error";
import * as Deleted from "@githost/rest/deleted";
import type { Deps } from "@githost/rest/deps";
import {
  READ_METER,
  WRITE_METER,
  callerOf,
  depsFor,
  depsOf,
  type RestCall,
} from "./rest-ops.ts";
import { json, pageQueryOf, pageResponse } from "./rest-http.ts";

/** A list's caller: a full credential's. A fine-grained token names repositories, and none of these. */
async function lister(call: RestCall): Promise<Deps> {
  const caller = await callerOf(call, READ_METER);
  if ((caller.principal?.token ?? null) !== null)
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message:
        "fine-grained tokens can't list deleted repositories; use a session or a full-access token",
    });
  return await depsFor(call, caller);
}

/** A repository's id in a path; 404 for anything that can't be one. */
function idOf(id: string): number {
  const n = /^\d{1,16}$/.test(id) ? Number(id) : 0;
  if (!Number.isSafeInteger(n) || n <= 0)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not Found",
    });
  return n;
}

/** @route GET /api/v3/user/deleted-repos */
async function getUserDeletedRepos(call: RestCall): Promise<Response> {
  const deps = await lister(call);
  const page = await Deleted.viewerDeletedRepos(deps, pageQueryOf(call.url));
  return pageResponse(deps.origin, call.url, page);
}

/** @route GET /api/v3/orgs/:org/deleted-repos */
async function getOrgDeletedRepos(
  call: RestCall,
  org: string,
): Promise<Response> {
  const deps = await lister(call);
  const page = await Deleted.listDeletedRepos(deps, org, pageQueryOf(call.url));
  return pageResponse(deps.origin, call.url, page);
}

/** @route POST /api/v3/deleted-repos/:id/restore */
async function postRestore(call: RestCall, id: string): Promise<Response> {
  const deps = await depsOf(call, WRITE_METER);
  return json(await Deleted.restoreDeletedRepo(deps, idOf(id)));
}

/** @route DELETE /api/v3/deleted-repos/:id */
async function deleteForGood(call: RestCall, id: string): Promise<Response> {
  const deps = await depsOf(call, WRITE_METER);
  await Deleted.purgeDeletedRepo(deps, idOf(id));
  return new Response(null, { status: 202 });
}

export { deleteForGood, getOrgDeletedRepos, getUserDeletedRepos, postRestore };
