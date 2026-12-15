// The record aspect's routes, within the repository's object `r<repoId>`: reads of the index the
// record pass keeps (record-ops.ts). can() once (one subrequest), then fixed local reads.
import {
  anonymous,
  job,
  principal,
  type Route,
} from "@githost/lib/route-table";

const read = [anonymous, principal, job];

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
    path: "/record/file",
    accepts: read,
    subrequests: 1,
    summary:
      "One record file (contents:read), ?path=: its body, and an issue's comments (oldest first, ≤100) and history (the last 50 changes), or a decision's facts. 404 when the index has no such file. Record.Conversation.",
  },
  {
    aspect: "record",
    method: "GET",
    path: "/record/board",
    accepts: read,
    subrequests: 1,
    summary:
      "A project's board (contents:read), ?project=<path> (the root: all), ?due=YYYY-MM-DD (only cards due by then): its schema's state values as columns, each with its count and first 50 cards by rank. 404 for no such project. Record.Board.",
  },
  {
    aspect: "record",
    method: "GET",
    path: "/record/similar",
    accepts: read,
    subrequests: 1,
    summary:
      "Open issue files with titles like ?title= (contents:read): at least two shared words, or all of the shorter title's; at most 5, from the newest 500. Record.Similar.",
  },
];

export { RECORD_ROUTES };
