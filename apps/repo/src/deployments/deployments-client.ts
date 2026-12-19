// The deployments aspect's typed client (backend-client): one function per route in
// deployments-routes.ts, each one call to the repository's object `r<repoId>` on the caller's seal
// (or a front's on it). An environment's name goes as one segment: `staging/eu` travels as
// `staging%2Feu`.
import { pathSegment as seg, queryString, skipOf } from "../client-url.ts";
import { callRepo, type CollabAccess } from "../issues/issues-client.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Deployments from "./deployments.ts";

const deploymentPath = (deploymentId: number): string =>
  "/deployments/" + seg(deploymentId);
const environmentPath = (name: string): string => "/environments/" + seg(name);

/** `GET /deployments`: newest first, narrowed by each filter given. */
async function listDeployments(
  access: CollabAccess,
  repoId: number,
  q: Deployments.ListQuery,
): Promise<Repo.Page<Deployments.Val>> {
  const path =
    "/deployments" +
    queryString({
      sha: q.sha ?? null,
      ref: q.ref ?? null,
      task: q.task ?? null,
      environment: q.environment ?? null,
      before: q.before ?? null,
      limit: q.limit ?? null,
      skip: skipOf(q),
    });
  return (await callRepo(access, repoId, "GET", path)).json<
    Repo.Page<Deployments.Val>
  >();
}

/** `GET /deployments/:id`; 404 when there's none. */
async function getDeployment(
  access: CollabAccess,
  repoId: number,
  deploymentId: number,
): Promise<Deployments.Val> {
  return (
    await callRepo(access, repoId, "GET", deploymentPath(deploymentId))
  ).json<Deployments.Val>();
}

/** `POST /deployments`: 201; 422 for a ref naming no commit, 409 for a context not passing. */
async function createDeployment(
  access: CollabAccess,
  repoId: number,
  create: Deployments.Create,
): Promise<Deployments.Val> {
  return (
    await callRepo(access, repoId, "POST", "/deployments", create)
  ).json<Deployments.Val>();
}

/** `DELETE /deployments/:id`: 204. */
async function deleteDeployment(
  access: CollabAccess,
  repoId: number,
  deploymentId: number,
): Promise<void> {
  await callRepo(access, repoId, "DELETE", deploymentPath(deploymentId));
}

/** `GET /deployments/:id/statuses`: newest first. */
async function listStatuses(
  access: CollabAccess,
  repoId: number,
  deploymentId: number,
  q: Deployments.StatusListQuery,
): Promise<Repo.Page<Deployments.StatusVal>> {
  const path =
    deploymentPath(deploymentId) +
    "/statuses" +
    queryString({
      before: q.before ?? null,
      limit: q.limit ?? null,
      skip: skipOf(q),
    });
  return (await callRepo(access, repoId, "GET", path)).json<
    Repo.Page<Deployments.StatusVal>
  >();
}

/** `GET /deployments/:id/statuses/:statusId`. */
async function getStatus(
  access: CollabAccess,
  repoId: number,
  deploymentId: number,
  statusId: number,
): Promise<Deployments.StatusVal> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      deploymentPath(deploymentId) + "/statuses/" + seg(statusId),
    )
  ).json<Deployments.StatusVal>();
}

/** `POST /deployments/:id/statuses`: 201. */
async function createStatus(
  access: CollabAccess,
  repoId: number,
  deploymentId: number,
  create: Deployments.StatusCreate,
): Promise<Deployments.StatusVal> {
  return (
    await callRepo(
      access,
      repoId,
      "POST",
      deploymentPath(deploymentId) + "/statuses",
      create,
    )
  ).json<Deployments.StatusVal>();
}

/** `GET /environments`: by name, with how many there are. */
async function listEnvironments(
  access: CollabAccess,
  repoId: number,
  q: Deployments.EnvironmentListQuery,
): Promise<Deployments.EnvironmentList> {
  const path =
    "/environments" + queryString({ limit: q.limit ?? null, skip: skipOf(q) });
  return (
    await callRepo(access, repoId, "GET", path)
  ).json<Deployments.EnvironmentList>();
}

/** `GET /environments/:name`; 404 when there's none. */
async function getEnvironment(
  access: CollabAccess,
  repoId: number,
  name: string,
): Promise<Deployments.EnvironmentVal> {
  return (
    await callRepo(access, repoId, "GET", environmentPath(name))
  ).json<Deployments.EnvironmentVal>();
}

/** `PUT /environments/:name`: made or touched. */
async function putEnvironment(
  access: CollabAccess,
  repoId: number,
  name: string,
  put: Deployments.EnvironmentPut,
): Promise<Deployments.EnvironmentVal> {
  return (
    await callRepo(access, repoId, "PUT", environmentPath(name), put)
  ).json<Deployments.EnvironmentVal>();
}

/** `DELETE /environments/:name`: 204. */
async function deleteEnvironment(
  access: CollabAccess,
  repoId: number,
  name: string,
): Promise<void> {
  await callRepo(access, repoId, "DELETE", environmentPath(name));
}

export {
  listDeployments,
  getDeployment,
  createDeployment,
  deleteDeployment,
  listStatuses,
  getStatus,
  createStatus,
  listEnvironments,
  getEnvironment,
  putEnvironment,
  deleteEnvironment,
};
