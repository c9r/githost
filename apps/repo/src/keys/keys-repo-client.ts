// Repo's `/keys` as a front calls it (backend-client): one function a route in keys-routes.ts's
// REPO_KEYS_ROUTES, each one call to the repository's object with the caller's seal. Repo decides who may.
import { callRepo, type CollabAccess } from "../issues/issues-client.ts";
import type * as Keys from "./keys.ts";

/** What a person sends: the same bodies, less whose the repository is, which Repo adds. */
type Save = Omit<Keys.SaveBody, keyof Keys.Write>;
type Change = Pick<Keys.ChangeBody, "version"> &
  Partial<Omit<Keys.ChangeBody, keyof Keys.Owner | "version">>;
/** `admin` is Repo's to say, from its can(). */
type Give = Omit<Keys.GiveBody, keyof Keys.Write | "admin">;

const keyPath = (ref: Keys.Ref): string => "/keys/" + String(ref.number);
const userPath = (ref: Keys.Ref, agentId: number): string =>
  keyPath(ref) + "/users/" + String(agentId);

const list = async (
  access: CollabAccess,
  repoId: number,
): Promise<Keys.Answer> =>
  (await callRepo(access, repoId, "GET", "/keys")).json<Keys.Answer>();

const view = async (
  access: CollabAccess,
  repoId: number,
  ref: Keys.Ref,
): Promise<Keys.View> =>
  (await callRepo(access, repoId, "GET", keyPath(ref))).json<Keys.View>();

const save = async (
  access: CollabAccess,
  repoId: number,
  body: Save,
): Promise<Keys.View> =>
  (await callRepo(access, repoId, "POST", "/keys", body)).json<Keys.View>();

const change = async (
  access: CollabAccess,
  repoId: number,
  ref: Keys.Ref,
  body: Change,
): Promise<Keys.View> =>
  (await callRepo(access, repoId, "PUT", keyPath(ref), body)).json<Keys.View>();

async function remove(
  access: CollabAccess,
  repoId: number,
  ref: Keys.Ref,
): Promise<void> {
  await callRepo(access, repoId, "DELETE", keyPath(ref));
}

const give = async (
  access: CollabAccess,
  repoId: number,
  ref: Keys.Ref,
  agentId: number,
  body: Give,
): Promise<Keys.View> =>
  (
    await callRepo(access, repoId, "PUT", userPath(ref, agentId), body)
  ).json<Keys.View>();

async function takeAway(
  access: CollabAccess,
  repoId: number,
  ref: Keys.Ref,
  agentId: number,
): Promise<void> {
  await callRepo(access, repoId, "DELETE", userPath(ref, agentId));
}

export type { Change, Give, Save };
export { change, give, list, remove, save, takeAway, view };
