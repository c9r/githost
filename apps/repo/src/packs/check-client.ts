// The pack aspect's connectivity check, for an administrator (backend-client): `POST /packs/check`
// and `GET /packs/check/:id` on the repository's object `r<repoId>`. `access` carries api's `check`
// seal, made once auth has said the caller is a site administrator.
import { callRepo, type CollabAccess } from "../issues/issues-client.ts";
import type * as Packs from "./packs.ts";

/** `POST /packs/check`: a check started (202 {id, running}), or nothing to check ({id: null, empty}). */
async function startCheck(
  access: CollabAccess,
  repoId: number,
): Promise<Packs.CheckStarted> {
  return (
    await callRepo(access, repoId, "POST", "/packs/check")
  ).json<Packs.CheckStarted>();
}

/** `GET /packs/check/:id`: the check's state (Packs.CheckState); a 404 for no such check. */
async function checkState(
  access: CollabAccess,
  repoId: number,
  id: string,
): Promise<Packs.CheckState> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/packs/check/" + encodeURIComponent(id),
    )
  ).json<Packs.CheckState>();
}

export { checkState, startCheck };
