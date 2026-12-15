// The objects aspect's typed client (backend-client), one call each to `r<repoId>`. A refusal is
// thrown as its HttpError.
import { callRepo, type CollabAccess } from "../issues/issues-client.ts";
import type * as Objects from "./objects.ts";

/** `POST /objects`: a blob, tree, commit or tag made from its parts. */
async function makeObject(
  access: CollabAccess,
  repoId: number,
  req: Objects.MakeRequest,
): Promise<Objects.Made> {
  return (
    await callRepo(access, repoId, "POST", "/objects", req)
  ).json<Objects.Made>();
}

/** `POST /objects/ref`: a ref pointed at an object stored already, as a push of it. */
async function pointRef(
  access: CollabAccess,
  repoId: number,
  req: Objects.PointRequest,
): Promise<Objects.Pointed> {
  return (
    await callRepo(access, repoId, "POST", "/objects/ref", req)
  ).json<Objects.Pointed>();
}

export { makeObject as make, pointRef as point };
