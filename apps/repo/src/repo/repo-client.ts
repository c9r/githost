// The repo aspect's typed client (backend-client): the repository object `r<repoId>` itself. The
// caller passes the seal it acts with, or none for an anonymous read; whether the caller may read
// the repository is the object's to decide (not-found for one who can't).
import { callRepo, type CollabAccess } from "../issues/issues-client.ts";
import type * as Repo from "./repo.ts";

/** `GET /`: the repository, the caller's permission, its protected patterns and open pulls. One subrequest. */
async function getRepo(
  access: CollabAccess,
  repoId: number,
): Promise<Repo.View> {
  return (await callRepo(access, repoId, "GET", "/")).json<Repo.View>();
}

/**
 * `PATCH /`: edit the name, description, homepage, default branch, visibility or settings (admin).
 * A rename is 422 when the owner already has a repository by that name. At most 2 subrequests.
 */
async function editRepo(
  access: CollabAccess,
  repoId: number,
  edit: Repo.Edit,
): Promise<Repo.Val> {
  return (await callRepo(access, repoId, "PATCH", "/", edit)).json<Repo.Val>();
}

/**
 * `DELETE /`: delete (admin). 204 at once; restorable for 90 days with `restoreRepo`, then purged.
 * The name stays held meanwhile.
 */
async function deleteRepo(access: CollabAccess, repoId: number): Promise<void> {
  await callRepo(access, repoId, "DELETE", "/");
}

/**
 * `POST /restore`: a deleted repository live again within its window (admin). 409 while the delete
 * is still settling, 404 once purged, 403 over-limit when the payer has no room.
 */
async function restoreRepo(
  access: CollabAccess,
  repoId: number,
): Promise<Repo.Val> {
  return (await callRepo(access, repoId, "POST", "/restore")).json<Repo.Val>();
}

export {
  getRepo as get,
  editRepo as edit,
  deleteRepo as remove,
  restoreRepo as restore,
};
