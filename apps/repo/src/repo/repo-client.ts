// The repo aspect's typed client (backend-client): the repository object `r<repoId>` itself. The
// caller passes the seal it acts with, or none for an anonymous read; whether the caller may read
// the repository is the object's to decide (not-found for one who can't).
import type { CodeVersion } from "@githost/lib/code-version";
import { HttpError } from "@githost/lib/http-error";
import type { PitrAnswer, PitrTarget } from "@githost/lib/pitr";
import type * as AgentWork from "../agent-work/agent-work.ts";
import { callRepo, type CollabAccess } from "../issues/issues-client.ts";
import type * as Members from "./members.ts";
import type * as Repo from "./repo.ts";

/** `GET /`: the repository, the caller's permission, its protected patterns and open pulls. One subrequest. */
async function getRepo(
  access: CollabAccess,
  repoId: number,
): Promise<Repo.View> {
  return (await callRepo(access, repoId, "GET", "/")).json<Repo.View>();
}

/**
 * `GET /version` (anyone): which upload of the repo Worker the object runs. Undefined where it
 * answers 404: its code is older than the route, so not this deploy's. One subrequest.
 */
async function getRepoVersion(
  access: CollabAccess,
  repoId: number,
): Promise<CodeVersion | undefined> {
  try {
    return await (
      await callRepo(access, repoId, "GET", "/version")
    ).json<CodeVersion>();
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) return undefined;
    throw error;
  }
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

/**
 * `POST /purge`: a deleted repository gone for good before its window ends. Its owner or an owner of
 * its organization only, signed in: 403 `sign-in-required` for an agent or a token. 409 for one that
 * isn't deleted, and for one not named `name` when that's given (what its caller confirmed). 202; its
 * name and its storage are freed when the purge's parts finish.
 */
async function purgeRepo(
  access: CollabAccess,
  repoId: number,
  name?: string,
): Promise<void> {
  await callRepo(
    access,
    repoId,
    "POST",
    "/purge",
    name === undefined ? undefined : { name },
  );
}

/**
 * `POST /transfer`: a new owner (a front's admin transfer, or auth's `retire` hand-back to an agent's
 * owner). Applied only while the owner is still `from` and `generation` is newer, so a repeat is a
 * no-op answered with the row as it stands. One subrequest.
 */
async function transferRepo(
  access: CollabAccess,
  repoId: number,
  transfer: Repo.Transfer,
): Promise<Repo.Val> {
  return (
    await callRepo(access, repoId, "POST", "/transfer", transfer)
  ).json<Repo.Val>();
}

/**
 * `POST /hand-back` (S(auth, retire)): a retired agent's work in this repository goes to its creator,
 * a bounded visit; again while `more`. One subrequest.
 */
async function handBackRepo(
  access: CollabAccess,
  repoId: number,
  body: AgentWork.HandBackBody,
): Promise<AgentWork.HandBackAnswer> {
  return (
    await callRepo(access, repoId, "POST", "/hand-back", body)
  ).json<AgentWork.HandBackAnswer>();
}

/**
 * `POST /pitr` (S(api, admin)): the repository's next session starts at the moment asked. 422 when
 * the storage refuses it. One subrequest.
 */
async function pitrRepo(
  access: CollabAccess,
  repoId: number,
  to: PitrTarget,
): Promise<PitrAnswer> {
  return (
    await callRepo(access, repoId, "POST", "/pitr", to)
  ).json<PitrAnswer>();
}

/** `POST /pitr/restart` (S(api, admin)): the object ends its session; the call always fails. */
async function restartRepo(
  access: CollabAccess,
  repoId: number,
): Promise<void> {
  await callRepo(access, repoId, "POST", "/pitr/restart");
}

/** `POST /roles/forget` (S(repo, roles)): the owner's Tenant's answers it holds go. No subrequest. */
async function forgetRoles(
  access: CollabAccess,
  repoId: number,
): Promise<void> {
  await callRepo(access, repoId, "POST", "/roles/forget");
}

/** `POST /roles/changed` (S(repo, roles)): a collaborator was added, changed or removed. No subrequest. */
async function roleChanged(
  access: CollabAccess,
  repoId: number,
  change: Members.Change,
): Promise<void> {
  await callRepo(access, repoId, "POST", "/roles/changed", change);
}

/**
 * `POST /facts/backfill` (S(repo, facts-backfill)): an archived repository sends its facts to its
 * Tenant again, which then knows it's archived, and one that hasn't worked out whether its default
 * branch passes does, and sends it (0). 204.
 */
async function backfillFacts(
  access: CollabAccess,
  repoId: number,
): Promise<void> {
  await callRepo(access, repoId, "POST", "/facts/backfill");
}

/** `GET /agent-work/:agentId` (S(repo, agent-work)): the merges it set to happen by themselves there, and its unfinished runs. */
async function agentWorkOf(
  access: CollabAccess,
  repoId: number,
  agentId: number,
): Promise<AgentWork.Answer> {
  return (
    await callRepo(access, repoId, "GET", "/agent-work/" + String(agentId))
  ).json<AgentWork.Answer>();
}

export {
  agentWorkOf as agentWork,
  forgetRoles,
  roleChanged,
  backfillFacts,
  getRepo as get,
  getRepoVersion as version,
  pitrRepo as pitr,
  restartRepo as restart,
  transferRepo as transfer,
  handBackRepo as handBack,
  editRepo as edit,
  deleteRepo as remove,
  restoreRepo as restore,
  purgeRepo as purge,
};
