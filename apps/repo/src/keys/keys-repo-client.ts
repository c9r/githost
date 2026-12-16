// Repo's `/keys` as a front calls it (backend-client): one function a route in keys-routes.ts's
// REPO_KEYS_ROUTES, each one call to the repository's object with the caller's seal. Repo decides who may.
import { callRepo, type CollabAccess } from "../issues/issues-client.ts";
import type * as Keys from "./keys.ts";

/** What a person sends: the same bodies, less whose the repository is, which Repo adds. */
/** `workflows` and `sure` may be left out: then it isn't given to workflows, and isn't sure. */
type Save = Omit<Keys.SaveBody, keyof Keys.Write | "workflows" | "sure"> & {
  readonly workflows?: boolean;
  readonly sure?: boolean;
};
/** `admin` is Repo's to say, never a caller's. */
type Change = Pick<Keys.ChangeBody, "version"> &
  Partial<Omit<Keys.ChangeBody, keyof Keys.Owner | "version" | "admin">>;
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

/** Let the repository's mirror push with it. */
const giveMirror = async (
  access: CollabAccess,
  repoId: number,
  ref: Keys.Ref,
): Promise<Keys.View> =>
  (
    await callRepo(access, repoId, "PUT", keyPath(ref) + "/mirror", {})
  ).json<Keys.View>();

async function takeMirror(
  access: CollabAccess,
  repoId: number,
  ref: Keys.Ref,
): Promise<void> {
  await callRepo(access, repoId, "DELETE", keyPath(ref) + "/mirror");
}

async function takeAway(
  access: CollabAccess,
  repoId: number,
  ref: Keys.Ref,
  agentId: number,
): Promise<void> {
  await callRepo(access, repoId, "DELETE", userPath(ref, agentId));
}

/** The same, by a key's name, for programs (api's /api/repos/:owner/:repo/keys). */
const namedPath = (name: string): string =>
  "/keys/named/" + encodeURIComponent(name);
const namedUserPath = (name: string, agentId: number): string =>
  namedPath(name) + "/users/" + String(agentId);

const viewNamed = async (
  access: CollabAccess,
  repoId: number,
  name: string,
): Promise<Keys.View> =>
  (await callRepo(access, repoId, "GET", namedPath(name))).json<Keys.View>();

/**
 * Save the key `name`, or change the one of that name. `body`: {value, or encrypted_value and key_id;
 * where; about?}, passed on as sent. `created`: it's new.
 */
async function putNamed(
  access: CollabAccess,
  repoId: number,
  name: string,
  body: unknown,
): Promise<{ readonly view: Keys.View; readonly created: boolean }> {
  const res = await callRepo(access, repoId, "PUT", namedPath(name), body);
  return { view: await res.json<Keys.View>(), created: res.status === 201 };
}

/** Who used a key and when, latest first: a page, and `after` for the next (by number or by name). */
const used = async (
  access: CollabAccess,
  repoId: number,
  key: Keys.Ref | string,
  after: string | null = null,
): Promise<Keys.RunsUsedAnswer> =>
  (
    await callRepo(
      access,
      repoId,
      "GET",
      (typeof key === "string" ? namedPath(key) : keyPath(key)) +
        "/uses" +
        (after === null ? "" : "?after=" + encodeURIComponent(after)),
    )
  ).json<Keys.RunsUsedAnswer>();

/** An agent asks for a key it lacks: {name, where, why}. */
const ask = async (
  access: CollabAccess,
  repoId: number,
  body: unknown,
): Promise<Keys.Ask> =>
  (await callRepo(access, repoId, "POST", "/keys/asks", body)).json<Keys.Ask>();

const asks = async (
  access: CollabAccess,
  repoId: number,
): Promise<Keys.AsksAnswer> =>
  (await callRepo(access, repoId, "GET", "/keys/asks")).json<Keys.AsksAnswer>();

/** A person gives the agent what it asked for: {value? (or encrypted_value and key_id), where?, until?}. */
const answer = async (
  access: CollabAccess,
  repoId: number,
  id: number,
  body: unknown,
): Promise<Keys.View> =>
  (
    await callRepo(access, repoId, "PUT", "/keys/asks/" + String(id), body)
  ).json<Keys.View>();

async function decline(
  access: CollabAccess,
  repoId: number,
  id: number,
): Promise<void> {
  await callRepo(access, repoId, "DELETE", "/keys/asks/" + String(id));
}

async function removeNamed(
  access: CollabAccess,
  repoId: number,
  name: string,
): Promise<void> {
  await callRepo(access, repoId, "DELETE", namedPath(name));
}

const giveNamed = async (
  access: CollabAccess,
  repoId: number,
  name: string,
  agentId: number,
  body: Give,
): Promise<Keys.View> =>
  (
    await callRepo(access, repoId, "PUT", namedUserPath(name, agentId), body)
  ).json<Keys.View>();

/** Let the repository's workflows use the key `name`. */
const giveWorkflowsNamed = async (
  access: CollabAccess,
  repoId: number,
  name: string,
  body: Omit<Keys.WorkflowsBody, keyof Keys.Write>,
): Promise<Keys.View> =>
  (
    await callRepo(access, repoId, "PUT", namedPath(name) + "/workflows", body)
  ).json<Keys.View>();

async function takeWorkflowsNamed(
  access: CollabAccess,
  repoId: number,
  name: string,
): Promise<void> {
  await callRepo(access, repoId, "DELETE", namedPath(name) + "/workflows");
}

/** Let the repository's mirror push with the key `name`. */
const giveMirrorNamed = async (
  access: CollabAccess,
  repoId: number,
  name: string,
): Promise<Keys.View> =>
  (
    await callRepo(access, repoId, "PUT", namedPath(name) + "/mirror", {})
  ).json<Keys.View>();

async function takeMirrorNamed(
  access: CollabAccess,
  repoId: number,
  name: string,
): Promise<void> {
  await callRepo(access, repoId, "DELETE", namedPath(name) + "/mirror");
}

async function takeNamed(
  access: CollabAccess,
  repoId: number,
  name: string,
  agentId: number,
): Promise<void> {
  await callRepo(access, repoId, "DELETE", namedUserPath(name, agentId));
}

export type { Change, Give, Save };
export {
  answer,
  ask,
  asks,
  decline,
  change,
  give,
  giveMirror,
  giveMirrorNamed,
  giveNamed,
  giveWorkflowsNamed,
  list,
  putNamed,
  remove,
  removeNamed,
  save,
  takeAway,
  takeMirror,
  takeMirrorNamed,
  takeNamed,
  takeWorkflowsNamed,
  used,
  view,
  viewNamed,
};
