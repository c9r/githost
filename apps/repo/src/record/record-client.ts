// The record aspect's typed client (backend-client): one function per route in record-routes.ts,
// each one call to `r<repoId>`, on issues-client.ts's callRepo.
import { queryString as query } from "../client-url.ts";
import { callRepo, type CollabAccess } from "../issues/issues-client.ts";
import type * as Record_ from "./record.ts";

/** `GET /record`: the root's page, or `project`'s. */
async function readRecord(
  access: CollabAccess,
  repoId: number,
  project = "",
): Promise<Record_.Summary> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/record" + query({ project: project === "" ? null : project }),
    )
  ).json<Record_.Summary>();
}

/** `GET /record/projects`: the projects at and below `under`, a page after `after`. */
async function listProjects(
  access: CollabAccess,
  repoId: number,
  under: string,
  after: string | null,
): Promise<Record_.ProjectList> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/record/projects" + query({ under: under === "" ? null : under, after }),
    )
  ).json<Record_.ProjectList>();
}

/** `POST /record/projects`: a new project's status file, one commit by the caller. Refusals throw. */
async function createProject(
  access: CollabAccess,
  repoId: number,
  req: Record_.NewProject,
): Promise<Record_.ProjectMade> {
  return (
    await callRepo(access, repoId, "POST", "/record/projects", req)
  ).json<Record_.ProjectMade>();
}

/** `GET /record/files`. */
async function listRecordFiles(
  access: CollabAccess,
  repoId: number,
  filter: {
    readonly kind?: "issue" | "decision" | undefined;
    readonly project?: string | undefined;
    readonly state?: string | undefined;
    readonly after?: string | undefined;
    readonly perPage?: number | undefined;
  } = {},
): Promise<Record_.FilesPage> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/record/files" +
        query({
          kind: filter.kind ?? null,
          project: filter.project ?? null,
          state: filter.state ?? null,
          after: filter.after ?? null,
          per_page: filter.perPage ?? null,
        }),
    )
  ).json<Record_.FilesPage>();
}

/** `GET /record/file?path=`. */
async function readRecordFile(
  access: CollabAccess,
  repoId: number,
  path: string,
): Promise<Record_.Conversation> {
  return (
    await callRepo(access, repoId, "GET", "/record/file" + query({ path }))
  ).json<Record_.Conversation>();
}

export {
  readRecord,
  listProjects,
  createProject,
  listRecordFiles,
  readRecordFile,
};
