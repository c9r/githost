// Removing a commit for good, for an administrator of the repository (backend-client; Repo
// packs/removal-ops.ts): `POST /refs/kept/removals`, `GET /refs/kept/removals/:id` and
// `POST /refs/kept/removals/:id/confirm` on the repository's object `r<repoId>`. The Repo decides
// who may (members:admin): 403 or 404 otherwise. One call each.
import { callRepo, type CollabAccess } from "../issues/issues-client.ts";
import type * as Removal from "./removal.ts";

/** `POST /refs/kept/removals`: a removal of `commit` asked for (202, looking). */
async function askRemoval(
  access: CollabAccess,
  repoId: number,
  commit: string,
): Promise<Removal.State> {
  return (
    await callRepo(access, repoId, "POST", "/refs/kept/removals", {
      commit,
    } satisfies Removal.Ask)
  ).json<Removal.State>();
}

/** `GET /refs/kept/removals/:id`: the removal's state; 404 for no such removal. */
async function removalState(
  access: CollabAccess,
  repoId: number,
  id: number,
): Promise<Removal.State> {
  return (
    await callRepo(access, repoId, "GET", "/refs/kept/removals/" + String(id))
  ).json<Removal.State>();
}

/** `POST /refs/kept/removals/:id/confirm`: a ready removal confirmed (202); 409 unless ready. */
async function confirmRemoval(
  access: CollabAccess,
  repoId: number,
  id: number,
): Promise<Removal.State> {
  return (
    await callRepo(
      access,
      repoId,
      "POST",
      "/refs/kept/removals/" + String(id) + "/confirm",
    )
  ).json<Removal.State>();
}

export { askRemoval, confirmRemoval, removalState };
