// The record aspect's routes, within the repository's object `r<repoId>`: reads of the index the
// record pass keeps (record-ops.ts). can() once (one subrequest), then fixed local reads.
import {
  anonymous,
  FRONTS,
  job,
  principal,
  type Route,
  service,
} from "@githost/lib/route-table";

/** The fronts' reads (api's REST record, mcp's `record` tool, web's pages) on the caller's seal. */
const read = [anonymous, principal, job, service(FRONTS, "collab")];
/**
 * The writes: the caller's own credential, or a front's call on the caller's seal (mcp's promote),
 * as POST /commits takes. can() checks the caller either way.
 */
const write = [principal, service(FRONTS, "collab")];
/** can() 1 or 2 (one who can't push is asked about again, as an issue's writer), the caller's login ≤ 1, the engine's blobs ≤ 1, commitFiles ≤ 11 but for its login (record-writes.ts). */
const WRITE_SUBREQUESTS = 15;

const RECORD_ROUTES: readonly Route[] = [
  {
    aspect: "record",
    method: "GET",
    path: "/record",
    accepts: read,
    subrequests: 1,
    summary:
      "The repository's record (contents:read): the root's page, or ?project=<path>'s: its status document, plan, sub-projects (most recently active first, ≤100), notes, for-you lines, and (the root) branches and activity. `pending` until the first pass. Record.Summary.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "record",
    method: "GET",
    path: "/record/transcripts",
    accepts: [service(["auth"], "session")],
    subrequests: 0,
    summary:
      "How sessions with a goal here keep their transcripts (`transcripts:`, `transcripts_days:` in .githost/config, as the last pass read it): {days, error}: 0 for none, null for the default, and why the config didn't parse, if it didn't. auth asks as it starts a session. Record.Transcripts.",
  },
  {
    aspect: "record",
    method: "GET",
    path: "/record/guide",
    accepts: [service(["auth"], "session")],
    subrequests: 3,
    summary:
      "?role=: the guide a session in that role runs with, as the caller it acts for may read it (contents:read, 1): the role's file, githost's own section, then AGENTS.md with its imports (CLAUDE.md where there's none, or beside it), at the default branch's tip (the engine's blobs ≤ 2). 422 no-role when there's no such file. Record.Guide.",
  },
  {
    aspect: "record",
    method: "GET",
    path: "/record/guide/check",
    accepts: [service(["auth"], "session")],
    subrequests: 1,
    summary:
      "?role=: whether a start may read that role's guide, as the caller it acts for (contents:read, 1), with no file read: the role's name, a default branch with commits, and a config that parses. auth asks it on the starter's seal before it records a start, and reads the guide itself from the start's queue (GET /record/guide). 204, or 422 no-role saying why.",
  },
  {
    aspect: "record",
    method: "GET",
    path: "/record/devcontainer",
    accepts: [service(["auth"], "session")],
    subrequests: 5,
    summary:
      "?agent=&agentOwner=&path=: what a codespace's start takes from the repository's devcontainer.json at the default branch's tip, as the caller it acts for and the agent that starts may both read it (contents:read, 1 each): .devcontainer/devcontainer.json, else .devcontainer.json, else the first .devcontainer/<name>/devcontainer.json by name, or `path` (the engine's blobs and tree ≤ 3). lib's DevcontainerStart: the job's `devcontainer`, the size its hostRequirements ask, and the image; a broken file answers a recovery config saying why, and so does any file where the agent's owner doesn't own the repository or it's a fork, since its commands would run with the agent's access. null when there's none. 422 when `path` isn't one Codespaces reads, or isn't there.",
  },
  {
    aspect: "record",
    method: "GET",
    path: "/record/files",
    accepts: read,
    subrequests: 1,
    summary:
      "Issue files (contents:read): ?kind=issue, project=<path> (the root: all), state, is=open|closed (closed: `state:` is the closed state), after=<path>, per_page (≤100); by path, `next` the cursor, with the open and closed counts. Record.FilesPage.",
  },
  {
    aspect: "record",
    method: "GET",
    path: "/record/projects",
    accepts: read,
    subrequests: 1,
    summary:
      "The projects (contents:read) at and below ?under=<path> (the root: every one, itself first), by path after ?after=<path>, ≤100, each with how many are below it; `next` the cursor, `truncated` when the pass stopped at its cap. 404 for an unknown `under`. Record.ProjectList.",
  },
  {
    aspect: "record",
    method: "POST",
    path: "/record/projects",
    // The fronts' writes (api's POST …/projects, the web's New project) on the caller's seal.
    accepts: [principal, job, service(FRONTS, "collab")],
    subrequests: 13,
    summary:
      "{name, parent?}: a new project, <parent>/<slug(name)>/<status file> holding \"# <name>\", one commit by the caller on the default branch's tip (commits-ops.ts commitFiles: contents:write there, path grants, the plan). 201 Record.ProjectMade; 409 no commits yet, or a status file already there; 422 the name, the parent, or status files turned off. can() 1, then commitFiles' own ≤12.",
  },
  {
    aspect: "record",
    method: "GET",
    path: "/record/file",
    accepts: read,
    subrequests: 1,
    summary:
      "One record file (contents:read), ?path=: its body, and an issue's comments (oldest first, ≤100) and history (the last 50 changes); an issue's parent (as `parent:` names it) and children (≤50 direct, the subtree's states counted over ≤1000, open ones due after it ≤20); what the reader may write. 404 when the index has no such file. Record.Conversation.",
  },
  {
    aspect: "record",
    method: "GET",
    path: "/record/board",
    accepts: read,
    subrequests: 3,
    summary:
      "A project's board (contents:read), ?project=<path> (the root: all), ?due=YYYY-MM-DD (only cards due by then), ?q=<a view's query> (@githost/lib/view-query; `@me` the viewer's login, one directory read when the credential doesn't carry it): its schema's state values as columns, each with its count, sums and first 50 cards by rank, among the first 2,000 issue files. 404 for no such project. Record.Board. With ?layout=list, a roadmap's list instead: the dated cards by start, then due, then path, 200 a page (?after=<next>), and with ?include=undated the open cards with neither date after them; each card's parent, children and whether the viewer can move it (contents:write, one more permission check). Record.BoardList.",
  },
  {
    aspect: "record",
    method: "GET",
    path: "/record/top",
    accepts: read,
    // can() 1; the directory, naming numbered issues' assignees, 1 when any has one.
    subrequests: 2,
    // The root's schema (a few rows), then from the indexes (record-top.ts) limit + 1 entries in all
    // plus each seek's first, a seek for each of at most TOP_STATES (8) open states and none: at
    // ?limit=10, 11 + 2 × 10. Then the shown cards' rows, numbers and assignees: 11 each, and a
    // numbered issue's assignees (GitHub's 10 each). Home asks for 3, measured in
    // test/record-top.test.ts at ≤ 25 (22 and 23, flat from 300 issues to 3,000).
    rows: { read: 200, written: 0 },
    summary:
      "The top of the repository's own order (contents:read): the open cards of its root board with the lowest ranks, ?limit= 1 to 10 (3 by default), in the order Home's \"What comes first\" shows them (rank, then project depth, then path), each card's path, project, number, title, state, rank and assignees, and whether more follow. From two indexes, so its reads don't grow with the number of issues. `indexed` false, and no cards, where the root's schema names its state or rank by other keys than the default's: read the board. Record.Top.",
  },
  {
    aspect: "record",
    method: "GET",
    path: "/record/board/grid",
    accepts: read,
    // can() 1, the engine's views.yaml read 1, the directory twice (who the cards name, by id and by
    // login), and `@me`'s login ≤ 1.
    subrequests: 5,
    // The cards (≤ ITEMS_SCAN, 6,000), each its number's row and a numbered issue's labels and
    // assignees; whether there were more (≤ 2,001); the schemas, the default branch's tip and meta.
    rows: { read: 20_000, written: 0 },
    summary:
      "A project's board in the Projects shapes (contents:read), ?project=<path>, ?view=<a views.yaml slug> (else the first), and a view page's query as GET /views/:n/page takes it (a roadmap's window and fields with the grid's): the board's cards (its issue files, at most 2,000, and at the root the numbered issues) as items, its schema's state and summed keys as fields, its views.yaml as views. {page: Projects.ViewPage (its grid, or its roadmap), warnings, viewsFile, pending, truncated}. 404 for no such project or view.",
  },
  {
    aspect: "record",
    method: "GET",
    path: "/record/schema",
    accepts: read,
    subrequests: 1,
    summary:
      "The schema a project's issues follow (contents:read), ?project=<path>: its issue folder's schema file, or the nearest above it, else githost's default; its text, and writeTo, where the project's own file goes. 404 for no such project. Record.Schema. can() 1, then local reads.",
  },
  {
    aspect: "record",
    method: "GET",
    path: "/record/counts",
    accepts: read,
    subrequests: 1,
    summary:
      "What a project's issues' front matter holds, counted (contents:read), ?project=<path>: {project, issues, keys: [{key, count, types, values: [{value, count}] ≤50, values_complete}] ≤50, keys_complete, issues_complete, pending}, from the issue index's first 2,000 issue files by path (main's readValueCounts). 404 for no such project, or issues turned off. can() 1, then one local read.",
  },
  {
    aspect: "record",
    method: "POST",
    path: "/record/issues",
    accepts: write,
    subrequests: WRITE_SUBREQUESTS,
    summary:
      "Open an issue file (contents:write), {project, title, body?, state?, assignees?, labels?}: one commit writing <project>/<issues>/<slug>.md, a free name (-2, -3 …). In the index at once. 201 with Record.Written (its number). Or {project, issues: [{title, body?, state?, parent?, assignees?, labels?}]}, 1 to 20 (the gateway's POST /conversations with issues[]): each named apart from the others, all in one commit, the same calls as one. 201 with Record.IssuesWritten; 422 past 20.",
  },
  {
    aspect: "record",
    method: "POST",
    path: "/record/comments",
    accepts: write,
    subrequests: WRITE_SUBREQUESTS,
    summary:
      "Comment on an issue file (contents:write), {issue: <path>, body}: one commit writing <issue dir>/<slug>/<date>-<login>.md. 201 with Record.Written.",
  },
  {
    aspect: "record",
    method: "GET",
    path: "/record/views",
    accepts: read,
    subrequests: 2,
    summary:
      "A project's saved views (contents:read), ?project=<path>: the nearest <issues>/views.yaml up the project tree, read whole (one engine read). {project, source, own, views, warnings}.",
  },
  {
    aspect: "record",
    method: "POST",
    path: "/record/views",
    accepts: write,
    subrequests: WRITE_SUBREQUESTS,
    summary:
      "Change a project's saved views (contents:write), ?project=<path>, {op: save|add|rename|move|delete, …}: one commit to the project's own views.yaml (started from the views it inherits), against the blob read. A save whose view changed since `was` is a 409; others' changes to other views merge. 201 with {path, commit, slug}.",
  },
  {
    aspect: "record",
    method: "POST",
    path: "/record/board/columns",
    accepts: write,
    subrequests: WRITE_SUBREQUESTS,
    summary:
      "Add a board column (contents:write), ?project=<path>, {value, before?}: one commit writing the project's schema file with the state value added before `before` (else before the last, which closes). 201 with Record.ColumnsWritten.",
  },
  {
    aspect: "record",
    method: "PATCH",
    path: "/record/board/columns",
    accepts: write,
    subrequests: WRITE_SUBREQUESTS,
    summary:
      "Edit a board column (contents:write), ?project=<path>, {from, to?, color?, description? (≤200), limit? (1 to 10,000)}, null clearing a detail: one commit writing the schema file (its x-githost.columns look) and, for a rename, moving the issue files in it that the schema governs (at most 50, within the board's read: past that, 422, git's to do). Record.ColumnsWritten.",
  },
  {
    aspect: "record",
    method: "DELETE",
    path: "/record/board/columns",
    accepts: write,
    subrequests: WRITE_SUBREQUESTS,
    summary:
      "Delete a board column (contents:write), ?project=<path>&value=<column>: one commit writing the schema file without it and its look. 404 no such column; 422 the last (closed) column, or any issue file in it on any branch. Record.ColumnsWritten.",
  },
  {
    aspect: "record",
    method: "POST",
    path: "/record/promote",
    accepts: write,
    subrequests: WRITE_SUBREQUESTS,
    summary:
      "Make an issue file's unticked checklist item a child issue (contents:write), {path, item, title?, body?}: one commit writing the child beside it (its parent key naming the file, its state the schema's first) and the item made a link to it. 422 when there's no such item, 409 when either file changed meanwhile. 201 with Record.Written (the child).",
  },
  {
    aspect: "record",
    method: "PATCH",
    path: "/record/file",
    accepts: write,
    subrequests: WRITE_SUBREQUESTS,
    summary:
      "Edit an issue or comment file (contents:write), {path, base: <blob read>, state?, assignees?, labels? (null removes), body?}: an issue's front matter in place (state under its schema's key), every other line as it was; a comment's body only (422 for anything else, or an empty body). 409 when it changed since `base`. Record.Written.",
  },
  {
    aspect: "record",
    method: "PATCH",
    path: "/record/cards",
    accepts: write,
    subrequests: WRITE_SUBREQUESTS,
    summary:
      "Move a card on its board, in one commit on the branch its file is on: {said, cards: [{path, column?, rank?, start?, due?, assignees?}]}, the card first and then any renumbered to make room (1 to 50, all on one branch); each value set under its issue's schema's key, null removing it, and nothing else of the file. By one who may push there, or by githost for someone with triage here, a protected branch or not; 403 on a locked one, 409 when a file changed meanwhile. Record.Written.",
  },
  {
    aspect: "record",
    method: "DELETE",
    path: "/record/file",
    accepts: write,
    subrequests: WRITE_SUBREQUESTS,
    summary:
      "Remove a comment file (contents:write), ?path=&base=<blob read>. 409 when it changed since. Record.Written.",
  },
];

export { RECORD_ROUTES };
