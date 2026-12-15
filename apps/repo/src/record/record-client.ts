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

/** `GET /record/board`. */
async function readBoard(
  access: CollabAccess,
  repoId: number,
  filter: {
    readonly project?: string | undefined;
    readonly due?: string | undefined;
  } = {},
): Promise<Record_.Board> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/record/board" +
        query({ project: filter.project ?? null, due: filter.due ?? null }),
    )
  ).json<Record_.Board>();
}

/** `GET /record/similar?title=`. */
async function similarIssues(
  access: CollabAccess,
  repoId: number,
  title: string,
): Promise<Record_.Similar> {
  return (
    await callRepo(access, repoId, "GET", "/record/similar" + query({ title }))
  ).json<Record_.Similar>();
}

export {
  readRecord,
  listRecordFiles,
  readRecordFile,
  readBoard,
  similarIssues,
};
