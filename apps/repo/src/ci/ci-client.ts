// The ci aspect's typed client (backend-client): one function per route in ci-routes.ts, each one
// call to the repository's object `r<repoId>`. The caller passes the seal it acts with (a person's,
// an agent's or a job's, or a front's on one), or none for an anonymous read.
import { pathSegment as seg, queryString as query } from "../client-url.ts";
import { callRepo, type CollabAccess } from "../issues/issues-client.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Ci from "./ci.ts";

/** GET /ci/commits/:oid/checks' params: a page, by name (the default) or failing first. */
interface CheckListParams extends Repo.PageParams {
  readonly order?: "name" | "state" | undefined;
}

const pageQuery = (q: Repo.PageParams): string =>
  query({ cursor: q.cursor ?? null, limit: q.limit ?? null });

/** `POST /ci/checks`: report a check run at a commit; its creator is the caller. */
async function createCheck(
  access: CollabAccess,
  repoId: number,
  write: Ci.CheckWrite,
): Promise<Ci.CheckVal> {
  return (
    await callRepo(access, repoId, "POST", "/ci/checks", write)
  ).json<Ci.CheckVal>();
}

/** `GET /ci/checks/:id`. */
async function getCheck(
  access: CollabAccess,
  repoId: number,
  checkId: number,
): Promise<Ci.CheckVal> {
  return (
    await callRepo(access, repoId, "GET", "/ci/checks/" + seg(checkId))
  ).json<Ci.CheckVal>();
}

/** `PATCH /ci/checks/:id`: its creator moves it on; a conclusion completes it. */
async function updateCheck(
  access: CollabAccess,
  repoId: number,
  checkId: number,
  write: Ci.CheckWrite,
): Promise<Ci.CheckVal> {
  return (
    await callRepo(access, repoId, "PATCH", "/ci/checks/" + seg(checkId), write)
  ).json<Ci.CheckVal>();
}

/** `GET /ci/commits/:oid/checks`: the newest check run per name at a commit, by name. */
async function listChecks(
  access: CollabAccess,
  repoId: number,
  oid: Repo.Oid,
  q: CheckListParams,
): Promise<Repo.Page<Ci.CheckVal>> {
  const params = query({
    cursor: q.cursor ?? null,
    limit: q.limit ?? null,
    order: q.order === "state" ? "state" : null,
  });
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/ci/commits/" + seg(oid) + "/checks" + params,
    )
  ).json<Repo.Page<Ci.CheckVal>>();
}

/** `GET /ci/states`: each commit's rolled-up state, in the order asked (at most 100 commits). */
async function commitStates(
  access: CollabAccess,
  repoId: number,
  oids: readonly Repo.Oid[],
): Promise<Ci.CommitState[]> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/ci/states?oids=" + oids.map((o) => seg(o)).join(","),
    )
  ).json<Ci.CommitState[]>();
}

/** `POST /ci/statuses/:oid`: a commit status; the newest per context counts. */
async function createStatus(
  access: CollabAccess,
  repoId: number,
  oid: Repo.Oid,
  create: Ci.StatusCreate,
): Promise<Ci.StatusVal> {
  return (
    await callRepo(access, repoId, "POST", "/ci/statuses/" + seg(oid), create)
  ).json<Ci.StatusVal>();
}

/** `GET /ci/commits/:oid/statuses`: the newest status per context, by context. */
async function listStatuses(
  access: CollabAccess,
  repoId: number,
  oid: Repo.Oid,
  q: Repo.PageParams,
): Promise<Repo.Page<Ci.StatusVal>> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/ci/commits/" + seg(oid) + "/statuses" + pageQuery(q),
    )
  ).json<Repo.Page<Ci.StatusVal>>();
}

/** `GET /ci/commits/:oid/status`: the combined status, failing contexts first. */
async function combinedStatus(
  access: CollabAccess,
  repoId: number,
  oid: Repo.Oid,
): Promise<Ci.CombinedStatus> {
  return (
    await callRepo(access, repoId, "GET", "/ci/commits/" + seg(oid) + "/status")
  ).json<Ci.CombinedStatus>();
}

export type { CheckListParams };
export {
  combinedStatus,
  commitStates,
  createCheck,
  createStatus,
  getCheck,
  listChecks,
  listStatuses,
  updateCheck,
};
