// The board tools (the gateway's board, schema and promote; program tests/parity/authority.ts
// A-708, A-710): the Repo's record routes on S(mcp, collab) for the caller's seal, so each tool's
// check is the route's: GET /record/board and GET /record/schema read with contents:read, and
// POST /record/promote writes with contents:write, as one commit by the caller.
//
// board and schema are the directory batch and one Repo read. promote reads the issue file first
// (its blob, the write's base), then promotes against it: a file changed in between is refused (409).
import * as RecordClient from "@githost/repo/record-client";
import {
  COLLAB_PURPOSE,
  S,
  WRITE_ONCE,
  collab,
  isResult,
  repoName,
  resolve,
  type Resolved,
} from "./collab-kit.ts";
import {
  READ,
  badArguments,
  object,
  str,
  toolResult,
  type Tool,
  type ToolArgs,
  type ToolContext,
} from "./tool.ts";

/** A project's directory as given: no leading or trailing slashes, "" the root. */
const projectOf = (a: ToolArgs): string =>
  (str(a, "path") ?? "").replace(/^\/+|\/+$/g, "");

const PROJECT = {
  type: "string",
  description: "The project's directory; \"\" or absent: the root's.",
};

/** The repository's page, under its current name. */
const repoPage = (ctx: ToolContext, names: Resolved): string =>
  ctx.links + "/" + names.repo.owner + "/" + names.repo.name;

/** A path as URL segments, each encoded. */
const segments = (p: string): string =>
  p.split("/").map(encodeURIComponent).join("/");

const board: Tool = {
  name: "board",
  title: "A board",
  description:
    "A project's board: its issue files (and those of the projects below it) in columns by state, ranked, at most 50 cards a column with each column's full count. The columns are the issue folder's schema's state values (see schema); issues with no state or one the schema doesn't list are counted in `outside`. Move a card by committing its file's front matter with commit_files.",
  inputSchema: object({ repo: S.repo, path: PROJECT }, ["repo"]),
  annotations: { title: "A board", ...READ },
  purpose: COLLAB_PURPOSE,
  // The directory batch, the board.
  bound: 2,
  write: false,
  async handler(a, ctx) {
    const r = repoName(a);
    if (typeof r === "string") return badArguments(r);
    const project = projectOf(a);
    const names = await resolve(ctx, r.owner, r.name, []);
    if (isResult(names)) return names;
    const repoId = names.repo.id;
    const read = await ctx.call("repo", (token) =>
      RecordClient.readBoard(collab(ctx, token), repoId, { project }),
    );
    return toolResult(false, {
      ...read,
      page:
        repoPage(ctx, names) +
        "/board" +
        (project === "" ? "" : "/" + segments(project)),
    });
  },
};

const schema: Tool = {
  name: "schema",
  title: "An issue schema",
  description:
    "The schema a project's issues follow: its issue folder's schema.yaml (or its parent project's, up to the root's), else githost's default (state todo/doing/done, the last closed; rank a number; assignees; labels). The state key's values are the board's columns. Returns the schema's keys, its source, and its text with write_to: commit that text there with commit_files to make the schema the project's own, then edit it. Loose: front matter outside it is accepted.",
  inputSchema: object({ repo: S.repo, path: PROJECT }, ["repo"]),
  annotations: { title: "An issue schema", ...READ },
  purpose: COLLAB_PURPOSE,
  // The directory batch, the schema.
  bound: 2,
  write: false,
  async handler(a, ctx) {
    const r = repoName(a);
    if (typeof r === "string") return badArguments(r);
    const project = projectOf(a);
    const names = await resolve(ctx, r.owner, r.name, []);
    if (isResult(names)) return names;
    const repoId = names.repo.id;
    const s = await ctx.call("repo", (token) =>
      RecordClient.readSchema(collab(ctx, token), repoId, project),
    );
    return toolResult(false, {
      project: s.project,
      source: s.source,
      state: s.state,
      rank: s.rank,
      parent: s.parent,
      due: s.due,
      start: s.start,
      sums: s.sums,
      warnings: s.warnings,
      text: s.text,
      write_to: s.writeTo,
    });
  },
};

/** An issue file's path from `subject` (`file:<path>`, or the path itself); the message when not. */
function issueFileOf(subject: string | undefined): string {
  if (subject === undefined) return "";
  if (/^issue:/.test(subject)) return "";
  return subject.replace(/^file:/, "").replace(/^\/+|\/+$/g, "");
}

const promote: Tool = {
  name: "promote",
  title: "Make a checklist item a child issue",
  description:
    "Makes an unticked checklist item (- [ ] text) of an issue file a child issue, in one commit as you: a new issue file beside it whose parent: names it, and the item made a plain link to the child (- [text](child.md)): the child carries its own state. `item` is the item's text as written; `title` defaults to it. Issue files only: a database issue's checklist isn't promoted.",
  inputSchema: object(
    {
      repo: S.repo,
      subject: {
        type: "string",
        description: "The issue file: `file:<path>` (issues/<slug>.md).",
      },
      item: { type: "string", minLength: 1, maxLength: 1024 },
      title: { type: "string", minLength: 1, maxLength: 256 },
      markdown: { type: "string", description: "The child's body." },
    },
    ["repo", "subject", "item"],
  ),
  annotations: {
    title: "Make a checklist item a child issue",
    ...WRITE_ONCE,
  },
  purpose: COLLAB_PURPOSE,
  // The directory batch, the file read, the promote.
  bound: 3,
  write: true,
  async handler(a, ctx) {
    const r = repoName(a);
    if (typeof r === "string") return badArguments(r);
    const path = issueFileOf(str(a, "subject"));
    if (path === "")
      return badArguments(
        "subject is required: an issue file, `file:<path>` (a database issue's checklist isn't promoted)",
      );
    const item = str(a, "item");
    if (item === undefined) return badArguments("item is required");
    const title = str(a, "title");
    const body = str(a, "markdown");
    const names = await resolve(ctx, r.owner, r.name, []);
    if (isResult(names)) return names;
    const repoId = names.repo.id;
    const read = await ctx.call("repo", (token) =>
      RecordClient.readRecordFile(collab(ctx, token), repoId, path),
    );
    const base = read.file.oid;
    if (base === null)
      return badArguments(path + " isn't an issue file: nothing to promote");
    const written = await ctx.call("repo", (token) =>
      RecordClient.promoteItem(collab(ctx, token), repoId, {
        path,
        base,
        item,
        ...(title !== undefined ? { title } : {}),
        ...(body !== undefined ? { body } : {}),
      }),
    );
    return toolResult(
      false,
      {
        ...written,
        subject: "file:" + written.path,
        page: repoPage(ctx, names) + "/issues/" + segments(written.path),
      },
      "opened file:" + written.path,
    );
  },
};

export { board, promote, schema };
