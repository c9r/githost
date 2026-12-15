// The record aspect's typed client (backend-client): one function per route in record-routes.ts,
// each one call to `r<repoId>`, on issues-client.ts's callRepo.
import { queryString as query } from "../client-url.ts";
import { callRepo, type CollabAccess } from "../issues/issues-client.ts";
import type * as Issues from "../issues/issues.ts";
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

/** A comment's reach as the wire carries it: account id to "now" or "send". */
type WireReach = { readonly [accountId: string]: Issues.ReachChoice };

/** `POST /record/issues`: state, assignees and labels optional. */
async function openIssueFile(
  access: CollabAccess,
  repoId: number,
  input: Pick<Record_.NewIssue, "project" | "title"> &
    Partial<Omit<Record_.NewIssue, "project" | "title">>,
): Promise<Record_.Written> {
  return (
    await callRepo(access, repoId, "POST", "/record/issues", input)
  ).json<Record_.Written>();
}

/** `POST /record/comments`: `mentions` the accounts its text names, `reach` how they hear it. */
async function commentOnFile(
  access: CollabAccess,
  repoId: number,
  input: {
    readonly issue: string;
    readonly body: string;
    readonly mentions?: readonly number[];
    readonly reach?: WireReach;
  },
): Promise<Record_.Written> {
  return (
    await callRepo(access, repoId, "POST", "/record/comments", input)
  ).json<Record_.Written>();
}

/** `PATCH /record/file`: `base` the blob read; null removes a key. */
async function editIssueFile(
  access: CollabAccess,
  repoId: number,
  input: Record_.IssueEdit,
): Promise<Record_.Written> {
  return (
    await callRepo(access, repoId, "PATCH", "/record/file", input)
  ).json<Record_.Written>();
}

/** `DELETE /record/file`: a comment file, `base` the blob read. */
async function deleteCommentFile(
  access: CollabAccess,
  repoId: number,
  path: string,
  base: string,
): Promise<Record_.Written> {
  return (
    await callRepo(
      access,
      repoId,
      "DELETE",
      "/record/file" + query({ path, base }),
    )
  ).json<Record_.Written>();
}

export type { WireReach };
export {
  readRecord,
  listProjects,
  createProject,
  listRecordFiles,
  readRecordFile,
  openIssueFile,
  commentOnFile,
  editIssueFile,
  deleteCommentFile,
  readBoard,
  similarIssues,
};
