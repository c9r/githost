// The pack aspect's administrator read (backend-client): `GET /packs/reclaim` on the repository's
// object `r<repoId>`, reclaim's state. `access` carries api's `reclaim-state` seal, made once auth
// has said the caller is a site administrator.
import { HttpError } from "@githost/lib/http-error";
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

/**
 * `POST /packs/guard`: an administrator's word to the roots log's update guard (api's
 * `reclaim-guard` seal), and reclaim's state as it then stands. Throws the 409 that says why not.
 */
async function reclaimGuard(
  access: CollabAccess,
  repoId: number,
  word: Packs.ReclaimGuardAction,
): Promise<Packs.ReclaimState> {
  return (
    await callRepo(access, repoId, "POST", "/packs/guard", word)
  ).json<Packs.ReclaimState>();
}

/** POST /packs/guard's body (Packs.ReclaimGuardAction), or a 400: api's and repo's check alike. */
function guardActionOf(v: unknown): Packs.ReclaimGuardAction {
  const bad = (message: string): never => {
    throw new HttpError({ status: 400, type: "contract", message });
  };
  if (typeof v !== "object" || v === null)
    return bad("The body must be an object");
  const action: unknown = Reflect.get(v, "action");
  const pack: unknown = Reflect.get(v, "pack");
  if (pack !== undefined && typeof pack !== "string")
    return bad("pack must be a pack's key");
  if (action === "restart") return { action };
  if (action === "release")
    return pack === undefined ? { action } : { action, pack };
  if (action === "put-back")
    return typeof pack === "string"
      ? { action, pack }
      : bad("put-back names its pack");
  return bad("action must be release, put-back or restart");
}

export { guardActionOf, reclaimDue, reclaimGuard, reclaimState };
