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

const RECORD_ROUTES: readonly Route[] = [
  {
    aspect: "record",
    method: "GET",
    path: "/record",
    accepts: read,
    subrequests: 1,
    summary:
      "The repository's record (contents:read): the root's page, or ?project=<path>'s: its status document, plan, sub-projects (most recently active first, ≤100), notes, for-you lines, and (the root) branches and activity. `pending` until the first pass. Record.Summary.",
  },
  {
    aspect: "record",
    method: "GET",
    path: "/record/files",
    accepts: read,
    subrequests: 1,
    summary:
      "Issue or decision files (contents:read): ?kind=issue|decision (issue), project=<path> (the root: all), state, after=<path>, per_page (≤100); by path, `next` the cursor. Record.FilesPage.",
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
    method: "GET",
    path: "/record/file",
    accepts: read,
    subrequests: 1,
    summary:
      "One record file (contents:read), ?path=: its body, and an issue's comments (oldest first, ≤100) and history (the last 50 changes), or a decision's facts. 404 when the index has no such file. Record.Conversation.",
  },
];

export { RECORD_ROUTES };
