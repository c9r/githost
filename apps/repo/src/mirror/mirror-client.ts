// Repo's `/mirror` as a front calls it (backend-client): one call each to the repository's object with the
// caller's seal. Repo decides who may.
import { callRepo, type CollabAccess } from "../issues/issues-client.ts";
import type * as Mirror from "./mirror.ts";

const view = async (
  access: CollabAccess,
  repoId: number,
): Promise<Mirror.View | null> =>
  (await callRepo(access, repoId, "GET", "/mirror")).json<Mirror.View | null>();

/** Set up, or set again. → the view, and whether it's new. */
async function put(
  access: CollabAccess,
  repoId: number,
  body: Mirror.PutBody,
): Promise<{ readonly view: Mirror.View; readonly created: boolean }> {
  const response = await callRepo(access, repoId, "PUT", "/mirror", body);
  return {
    view: await response.json<Mirror.View>(),
    created: response.status === 201,
  };
}

async function remove(access: CollabAccess, repoId: number): Promise<void> {
  await callRepo(access, repoId, "DELETE", "/mirror");
}

const pushNow = async (
  access: CollabAccess,
  repoId: number,
): Promise<Mirror.View> =>
  (await callRepo(access, repoId, "POST", "/mirror/push")).json<Mirror.View>();

export { pushNow, put, remove, view };
