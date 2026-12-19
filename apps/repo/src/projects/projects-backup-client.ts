// A Project's export and restore as a typed client for api (backend-client), on S(api, admin) acting
// for a site administrator. Every call goes to the Project's own object but the restore's start,
// which RepoService answers (projects-service.ts). Each is one subrequest.
import {
  type DomainStub,
  fetchDomain,
  formatAuthorization,
} from "@githost/lib/domain-fetch";
import { fromHttpErrorResponse } from "@githost/lib/http-error";
import type { Page } from "../export/export.ts";
import type { Manifest } from "./projects-backup.ts";

interface ProjectsBackupAccess {
  readonly RepoService: DomainStub;
  readonly ProjectDomain: { getByName(name: string): DomainStub };
  readonly token: string;
}

async function call(
  access: ProjectsBackupAccess,
  to: DomainStub,
  method: string,
  path: string,
  body?: unknown,
) {
  const res = await fetchDomain(to, "https://repo" + path, {
    method,
    headers: {
      ...formatAuthorization(access.token),
      "Content-Type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!res.ok) throw await fromHttpErrorResponse(res);
  return res;
}

const project = (access: ProjectsBackupAccess, id: number): DomainStub =>
  access.ProjectDomain.getByName("p" + String(id));

const segment = encodeURIComponent;

/** `POST /export`: a snapshot started, any open one replaced. */
const startExport = async (
  access: ProjectsBackupAccess,
  id: number,
): Promise<Manifest> =>
  (await call(access, project(access, id), "POST", "/export")).json<Manifest>();

/** `GET /export/:export`: the open snapshot's manifest, held for longer. */
const manifest = async (
  access: ProjectsBackupAccess,
  id: number,
  exportId: string,
): Promise<Manifest> =>
  (
    await call(
      access,
      project(access, id),
      "GET",
      "/export/" + segment(exportId),
    )
  ).json<Manifest>();

/** `GET /export/:export/tables/:table?after=`: a page of a table at the snapshot's moment. */
const page = async (
  access: ProjectsBackupAccess,
  id: number,
  exportId: string,
  table: string,
  after: string,
): Promise<Page> =>
  (
    await call(
      access,
      project(access, id),
      "GET",
      "/export/" +
        segment(exportId) +
        "/tables/" +
        segment(table) +
        "?after=" +
        segment(after),
    )
  ).json<Page>();

/** `DELETE /export/:export`: the snapshot ended. */
async function dropExport(
  access: ProjectsBackupAccess,
  id: number,
  exportId: string,
): Promise<void> {
  const path = "/export/" + segment(exportId);
  await (await call(access, project(access, id), "DELETE", path)).text();
}

/** RepoService's `POST /projects/restore`: the Project numbered as it was, and its restore begun. */
const startRestore = async (
  access: ProjectsBackupAccess,
  body: unknown,
): Promise<{ readonly id: number; readonly restore: string }> =>
  (
    await call(access, access.RepoService, "POST", "/projects/restore", body)
  ).json<{ id: number; restore: string }>();

/** `POST /restore/:restore/tables/:table`: a page of rows staged. */
const restoreRows = async (
  access: ProjectsBackupAccess,
  id: number,
  restore: string,
  table: string,
  body: unknown,
): Promise<{ readonly staged: number }> =>
  (
    await call(
      access,
      project(access, id),
      "POST",
      "/restore/" + segment(restore) + "/tables/" + segment(table),
      body,
    )
  ).json<{ staged: number }>();

/** `POST /restore/:restore/commit`: the staged rows made the Project. */
const commitRestore = async (
  access: ProjectsBackupAccess,
  id: number,
  restore: string,
): Promise<{
  readonly rows: number;
  readonly repositories: readonly number[];
}> =>
  (
    await call(
      access,
      project(access, id),
      "POST",
      "/restore/" + segment(restore) + "/commit",
    )
  ).json<{ rows: number; repositories: number[] }>();

/** `POST /restore/:restore/repositories/:repo`: one restored repository told its items, and linked. */
async function restoreRepository(
  access: ProjectsBackupAccess,
  id: number,
  restore: string,
  repoId: number,
): Promise<void> {
  const path =
    "/restore/" + segment(restore) + "/repositories/" + String(repoId);
  await (await call(access, project(access, id), "POST", path)).text();
}

/** `DELETE /restore/:restore`: the restore over; one not committed gives its number back. */
async function dropRestore(
  access: ProjectsBackupAccess,
  id: number,
  restore: string,
): Promise<void> {
  const path = "/restore/" + segment(restore);
  await (await call(access, project(access, id), "DELETE", path)).text();
}

export type { ProjectsBackupAccess };
export {
  commitRestore,
  dropExport,
  dropRestore,
  manifest,
  page,
  restoreRepository,
  restoreRows,
  startExport,
  startRestore,
};
