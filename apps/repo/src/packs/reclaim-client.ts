// The pack aspect's administrator read (backend-client): `GET /packs/reclaim` on the repository's
// object `r<repoId>`, reclaim's state. `access` carries api's `reclaim-state` seal, made once auth
// has said the caller is a site administrator.
import { callRepo, type CollabAccess } from "../issues/issues-client.ts";
import type * as Packs from "./packs.ts";

/** `GET /packs/reclaim`: reclaim's state (Packs.ReclaimState). */
async function reclaimState(
  access: CollabAccess,
  repoId: number,
): Promise<Packs.ReclaimState> {
  return (
    await callRepo(access, repoId, "GET", "/packs/reclaim")
  ).json<Packs.ReclaimState>();
}

/** `POST /packs/reclaim`: reclaim due now (api's `reclaim-due` seal), and its state as it then stands. */
async function reclaimDue(
  access: CollabAccess,
  repoId: number,
): Promise<Packs.ReclaimState> {
  return (
    await callRepo(access, repoId, "POST", "/packs/reclaim")
  ).json<Packs.ReclaimState>();
}

export { reclaimDue, reclaimState };
