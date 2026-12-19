// The record aspect's typed client (backend-client): one function per route in record-routes.ts,
// each one call to `r<repoId>`, on issues-client.ts's callRepo.
import type { DevcontainerStart } from "@githost/lib/devcontainer";
import { queryString as query } from "../client-url.ts";
import { callRepo, type CollabAccess } from "../issues/issues-client.ts";
import type * as Issues from "../issues/issues.ts";
import { roadmapParams } from "../projects/projects-params.ts";
import type * as Projects from "../projects/projects.ts";
import type * as ViewsFile from "./record-views-file.ts";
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

/** `GET /record/transcripts`: how sessions with a goal here keep their transcripts (auth's). */
async function readTranscripts(
  access: CollabAccess,
  repoId: number,
): Promise<Record_.Transcripts> {
  return (
    await callRepo(access, repoId, "GET", "/record/transcripts")
  ).json<Record_.Transcripts>();
}

/**
 * `GET /record/guide`: a role's guide, read for an account auth's queue acts for by id. `owner`: an
 * agent's, null for a person, which the Repo judges the read by.
 */
async function readGuide(
  access: CollabAccess,
  repoId: number,
  role: string,
  owner: number | null,
): Promise<Record_.Guide> {
  const q: Record<string, string> = { role };
  if (owner !== null) q["owner"] = String(owner);
  return (
    await callRepo(access, repoId, "GET", "/record/guide" + query(q))
  ).json<Record_.Guide>();
}

/**
 * `GET /record/devcontainer`: what a codespace's start takes from the repository's devcontainer.json,
 * or null (auth's, acting for the starter as a guide's read does). `agent` is the one that starts.
 */
async function readDevcontainer(
  access: CollabAccess,
  repoId: number,
  path: string | null,
  owner: number | null,
  agent: { readonly accountId: number; readonly ownerId: number },
): Promise<DevcontainerStart | null> {
  const q: Record<string, string> = {
    agent: String(agent.accountId),
    agentOwner: String(agent.ownerId),
  };
  if (path !== null) q["path"] = path;
  if (owner !== null) q["owner"] = String(owner);
  return (
    await callRepo(access, repoId, "GET", "/record/devcontainer" + query(q))
  ).json<DevcontainerStart | null>();
}

/** `GET /record/guide/check`: whether the starter may read a role's guide, without reading it (auth's). */
async function checkGuide(
  access: CollabAccess,
  repoId: number,
  role: string,
): Promise<void> {
  await callRepo(
    access,
    repoId,
    "GET",
    "/record/guide/check" + query({ role }),
  );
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
    readonly kind?: "issue" | undefined;
    readonly project?: string | undefined;
    readonly state?: string | undefined;
    readonly is?: "open" | "closed" | undefined;
    /** A label, an assignee's login (`none` for no one, `*` for anyone), an opener's account id. */
    readonly label?: string | undefined;
    readonly assignee?: string | undefined;
    readonly author?: number | undefined;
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
          is: filter.is ?? null,
          label: filter.label ?? null,
          assignee: filter.assignee ?? null,
          author: filter.author ?? null,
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
    /** A view's written query (@githost/lib/view-query). */
    readonly q?: string | undefined;
    /** One column's cards (a state; "" those with none) from `offset`, a page of them. */
    readonly column?: string | undefined;
    readonly offset?: number | undefined;
  } = {},
): Promise<Record_.Board> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/record/board" +
        query({
          project: filter.project ?? null,
          due: filter.due ?? null,
          q: filter.q ?? null,
          column: filter.column ?? null,
          offset: filter.offset === undefined ? null : String(filter.offset),
        }),
    )
  ).json<Record_.Board>();
}

/** `GET /record/top`: the open cards at the top of the repository's own order, at most `limit`. */
async function readTop(
  access: CollabAccess,
  repoId: number,
  limit: number,
): Promise<Record_.Top> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/record/top" + query({ limit: String(limit) }),
    )
  ).json<Record_.Top>();
}

/** `GET /record/counts`: what a project's issues' front matter holds, counted. */
async function readCounts(
  access: CollabAccess,
  repoId: number,
  project: string,
): Promise<Record_.ValueCounts> {
  return (
    await callRepo(access, repoId, "GET", "/record/counts" + query({ project }))
  ).json<Record_.ValueCounts>();
}

/** `GET /record/schema`: the schema a project's issues follow, and its text. */
async function readSchema(
  access: CollabAccess,
  repoId: number,
  project: string,
): Promise<Record_.Schema> {
  return (
    await callRepo(access, repoId, "GET", "/record/schema" + query({ project }))
  ).json<Record_.Schema>();
}

/** `GET /record/board?layout=list`: a roadmap's list, a page at a time (`after` a page's `next`). */
async function readBoardList(
  access: CollabAccess,
  repoId: number,
  filter: {
    readonly project?: string | undefined;
    /** A view's written query (@githost/lib/view-query). */
    readonly q?: string | undefined;
    /** Add the open cards with neither date, after the dated ones. */
    readonly undated?: boolean | undefined;
    readonly after?: string | undefined;
  } = {},
): Promise<Record_.BoardList> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/record/board" +
        query({
          layout: "list",
          project: filter.project ?? null,
          q: filter.q ?? null,
          include: filter.undated === true ? "undated" : null,
          after: filter.after ?? null,
        }),
    )
  ).json<Record_.BoardList>();
}

/** `GET /record/board/grid`: a project's board in the Projects shapes, one view's page as its query asks. */
async function readFileGrid(
  access: CollabAccess,
  repoId: number,
  project: string,
  /** A views.yaml view's slug; null for the first. */
  view: string | null,
  q: Projects.RoadmapQuery,
): Promise<Record_.FileGrid> {
  const p = roadmapParams(q);
  p.set("project", project);
  if (view !== null) p.set("view", view);
  return (
    await callRepo(access, repoId, "GET", "/record/board/grid?" + p.toString())
  ).json<Record_.FileGrid>();
}

/** A comment's reach as the wire carries it: account id to "now" or "send". */
type WireReach = { readonly [accountId: string]: Issues.ReachChoice };

/** `POST /record/issues`: state, parent, assignees and labels optional. */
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

/** `POST /record/issues` with `issues` (≤ ISSUES_BATCH): the issue files, in `project`, in one commit. */
async function openIssueFiles(
  access: CollabAccess,
  repoId: number,
  project: string,
  issues: readonly (Pick<Record_.NewIssue, "title"> &
    Partial<Omit<Record_.NewIssue, "project" | "title">>)[],
): Promise<Record_.IssuesWritten> {
  return (
    await callRepo(access, repoId, "POST", "/record/issues", {
      project,
      issues,
    })
  ).json<Record_.IssuesWritten>();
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

/** `POST /record/board/columns?project=`: a column added, before `before` or the closing one. */
async function addBoardColumn(
  access: CollabAccess,
  repoId: number,
  project: string,
  input: { readonly value: string; readonly before?: string | null },
): Promise<Record_.ColumnsWritten> {
  return (
    await callRepo(
      access,
      repoId,
      "POST",
      "/record/board/columns?project=" + encodeURIComponent(project),
      input,
    )
  ).json<Record_.ColumnsWritten>();
}

/** `PATCH /record/board/columns?project=`: a column renamed, its issues moved with it. */
async function renameBoardColumn(
  access: CollabAccess,
  repoId: number,
  project: string,
  input: { readonly from: string; readonly to: string },
): Promise<Record_.ColumnsWritten> {
  return (
    await callRepo(
      access,
      repoId,
      "PATCH",
      "/record/board/columns?project=" + encodeURIComponent(project),
      input,
    )
  ).json<Record_.ColumnsWritten>();
}

/**
 * `PATCH /record/board/columns?project=`: a column edited, any of renamed (`to`, its issues moved
 * with it) and its color, description and limit set (null clearing one).
 */
async function editBoardColumn(
  access: CollabAccess,
  repoId: number,
  project: string,
  input: Readonly<Record<string, unknown>> & { readonly from: string },
): Promise<Record_.ColumnsWritten> {
  return (
    await callRepo(
      access,
      repoId,
      "PATCH",
      "/record/board/columns?project=" + encodeURIComponent(project),
      input,
    )
  ).json<Record_.ColumnsWritten>();
}

/** `DELETE /record/board/columns?project=&value=`: an empty column deleted (never the closed one). */
async function deleteBoardColumn(
  access: CollabAccess,
  repoId: number,
  project: string,
  value: string,
): Promise<Record_.ColumnsWritten> {
  return (
    await callRepo(
      access,
      repoId,
      "DELETE",
      "/record/board/columns" + query({ project, value }),
    )
  ).json<Record_.ColumnsWritten>();
}

/** `GET /record/views?project=`: the views the project's page shows. */
async function readViews(
  access: CollabAccess,
  repoId: number,
  project: string,
): Promise<Record_.Views> {
  return (
    await callRepo(access, repoId, "GET", "/record/views" + query({ project }))
  ).json<Record_.Views>();
}

/** `POST /record/views?project=`: one change to the project's views, one commit. */
async function changeViews(
  access: CollabAccess,
  repoId: number,
  project: string,
  change: ViewsFile.ViewOp,
): Promise<Record_.ViewsWritten> {
  return (
    await callRepo(
      access,
      repoId,
      "POST",
      "/record/views" + query({ project }),
      change,
    )
  ).json<Record_.ViewsWritten>();
}

/** `POST /record/promote`: a checklist item made a child issue; `base` the blob read; `title` defaults to the item. */
async function promoteItem(
  access: CollabAccess,
  repoId: number,
  input: {
    readonly path: string;
    readonly base: string;
    readonly item: string;
    readonly title?: string;
    readonly body?: string;
  },
): Promise<Record_.Written> {
  return (
    await callRepo(access, repoId, "POST", "/record/promote", input)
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

/** `PATCH /record/cards`: a card moved on its board, in one commit. */
async function moveCards(
  access: CollabAccess,
  repoId: number,
  input: Record_.CardMoves,
): Promise<Record_.Moved> {
  return (
    await callRepo(access, repoId, "PATCH", "/record/cards", input)
  ).json<Record_.Moved>();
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
  checkGuide,
  readRecord,
  readTranscripts,
  readDevcontainer,
  readGuide,
  listProjects,
  createProject,
  listRecordFiles,
  readRecordFile,
  openIssueFile,
  openIssueFiles,
  commentOnFile,
  editIssueFile,
  moveCards,
  promoteItem,
  readViews,
  changeViews,
  addBoardColumn,
  renameBoardColumn,
  editBoardColumn,
  deleteBoardColumn,
  deleteCommentFile,
  readBoard,
  readBoardList,
  readFileGrid,
  readTop,
  readSchema,
  readCounts,
};
