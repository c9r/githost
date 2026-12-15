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

export { getRepo as get };
