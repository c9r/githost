// The board tools (the gateway's board, schema and promote; program tests/parity/authority.ts
// A-708, A-710): the Repo's record routes on S(mcp, collab) for the caller's seal, so each tool's
// check is the route's: GET /record/board and GET /record/schema read with contents:read, and
// POST /record/promote writes with contents:write, as one commit by the caller.
//
// board and schema are the directory batch and one Repo read. promote takes an issue by number in
// one write (POST /issues/:n/promote, issues:write, the author or triage); for an issue file by path
// it reads the file first (its blob, the write's base), then promotes against it: a file changed in
// between is refused (409).
import { mentionsAmong } from "@githost/rest/names";
import { issueSlug } from "@githost/lib/record-page";
import * as IssuesClient from "@githost/repo/issues-client";
import * as RecordClient from "@githost/repo/record-client";
import type * as Record_ from "@githost/repo/record";
import {
  COLLAB_PURPOSE,
  S,
  WRITE_ONCE,
  collab,
  isResult,
  mentionLogins,
  pageOf,
  repoName,
  resolve,
  type Resolved,
} from "./collab-kit.ts";
import {
  READ,
  badArguments,
  int,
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

/** Cards a column shows in the summary: enough to see what's on top, small enough for one result. */
const TOP = 5;

/** A card as the board tool lists it: what tells cards apart; `issue` reads the rest. */
// A numbered issue's card (path `#12` on the record's board) has no file: its number is what names it.
const brief = (c: Record_.Card) => ({
  ...(/^#\d+$/.test(c.path) ? {} : { path: c.path }),
  number: c.number,
  title: c.title,
  rank: c.rank,
  assignees: c.assignees,
  labels: c.labels,
  due: c.due,
  ...(c.parent === null ? {} : { parent: c.parent.title }),
  ...(c.branch === null ? {} : { branch: c.branch }),
});

const board: Tool = {
  name: "board",
  title: "A board",
  description:
    "A project's board: its issue files (and those of the projects below it) in columns by state; the root board has the repository's numbered issues too, each named by its number alone (no path), an open one with no column in the first, a closed one in the last, ranked ones first by rank, then the rest newest first. Without `column`, a summary: each column's count and its top 5 cards. With `column` (a state; \"\" for cards with none), that column's cards, 50 at a time from `offset` (each answer's `next`, null at the end). A card here is brief; `issue` reads one whole. `rest` links a column's table on the web. `updating` is true while the board hasn't read the latest push yet: a file just pushed with git may not be on it until that's false (seconds, usually). The columns are the issue folder's schema's state values (see schema); issues with no state or one the schema doesn't list are counted in `outside`. Move any card, a file or not, with update_issue's `column` and `rank`.",
  inputSchema: object(
    {
      repo: S.repo,
      path: PROJECT,
      column: {
        type: "string",
        description:
          'One column\'s cards, a page at a time: its state, or "" for cards with none.',
      },
      offset: {
        type: "integer",
        minimum: 0,
        maximum: 2000,
        description: "Where in the column to start: the last answer's `next`.",
      },
    },
    ["repo"],
  ),
  annotations: { title: "A board", ...READ },
  purpose: COLLAB_PURPOSE,
  // The directory batch, the board.
  bound: 2,
  write: false,
  async handler(a, ctx) {
    const r = repoName(a);
    if (typeof r === "string") return badArguments(r);
    const project = projectOf(a);
    // "" is a column too: the cards with no state.
    const column = typeof a["column"] === "string" ? a["column"] : undefined;
    const offset = int(a, "offset", 0, 2000);
    if (typeof offset === "string") return badArguments(offset);
    if (offset !== undefined && column === undefined)
      return badArguments("offset pages a column: give column too");
    const names = await resolve(ctx, r.owner, r.name, []);
    if (isResult(names)) return names;
    const repoId = names.repo.id;
    const read = await ctx.call("repo", (token) =>
      RecordClient.readBoard(collab(ctx, token), repoId, {
        project,
        ...(column === undefined ? {} : { column, offset: offset ?? 0 }),
      }),
    );
    const page =
      repoPage(ctx, names) +
      "/board" +
      (project === "" ? "" : "/" + segments(project));
    const rest = (value: string | null) =>
      page +
      "?layout=table" +
      (value === null ? "" : "#" + encodeURIComponent(value));
    if (column !== undefined) {
      const want = column === "" ? null : column;
      const c = read.columns.find((x) => x.value === want);
      const from = offset ?? 0;
      const cards = c?.cards ?? [];
      const end = from + cards.length;
      return toolResult(false, {
        project: read.project,
        column: want,
        count: c?.count ?? 0,
        offset: from,
        cards: cards.map(brief),
        next: c !== undefined && end < c.count ? end : null,
        rest: rest(want),
        updating: read.pending,
        page,
      });
    }
    // A summary, so even a big board fits one result: counts, and what's on top of each column.
    return toolResult(false, {
      project: read.project,
      schema: read.schema,
      columns: read.columns.map((c) => ({
        value: c.value,
        count: c.count,
        unlisted: c.unlisted,
        limit: c.limit,
        top: c.cards.slice(0, TOP).map(brief),
        ...(c.count > TOP
          ? {
              more: c.count - Math.min(TOP, c.cards.length),
              rest: rest(c.value),
            }
          : {}),
      })),
      outside: read.outside,
      truncated: read.truncated,
      updating: read.pending,
      page,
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
  return subject.replace(/^file:/, "").replace(/^\/+|\/+$/g, "");
}

/** The child file a promote opened, as the tool answers it. */
const promotedFile = (
  ctx: ToolContext,
  names: Resolved,
  made: { readonly number: number | null; readonly commit: string | null },
  path: string,
): ReturnType<typeof toolResult> =>
  toolResult(
    false,
    {
      path,
      commit: made.commit,
      number: made.number,
      subject: "file:" + path,
      page: repoPage(ctx, names) + "/issues/" + segments(issueSlug(path)),
    },
    "opened file:" + path,
  );

/** An issue's number from `subject` (`issue:12`, `#12` or `12`); undefined for a file's path. */
function issueNumberOf(subject: string | undefined): number | undefined {
  const digits = /^(?:issue:|#)?([1-9]\d{0,14})$/.exec(subject ?? "")?.[1];
  return digits === undefined ? undefined : Number(digits);
}

const promote: Tool = {
  name: "promote",
  title: "Make a checklist item a child issue",
  description:
    "Makes an unticked checklist item (- [ ] text) of an issue an issue of its own, as you, and the item a plain line naming it: the child carries its own state. An issue's item becomes `- text (#12)`, for its author or triage and up. An issue file's child is a new file beside it whose parent: names it, the item a link to it (- [text](child.md)), in one commit. `item` is the item's text as written; `title` defaults to it.",
  inputSchema: object(
    {
      repo: S.repo,
      subject: {
        type: "string",
        description:
          "The issue: its number (`issue:12`), or an issue file's path (`file:issues/<slug>.md`).",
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
  // The directory batch, the file read (by path only), the promote.
  bound: 3,
  write: true,
  tells: true,
  async handler(a, ctx) {
    const r = repoName(a);
    if (typeof r === "string") return badArguments(r);
    const subject = str(a, "subject");
    const number = issueNumberOf(subject);
    const path = issueFileOf(subject);
    if (path === "" || (number === undefined && /^(issue:|#)/.test(path)))
      return badArguments(
        "subject is required: an issue's number, `issue:12`, or an issue file, `file:<path>`",
      );
    const item = str(a, "item");
    if (item === undefined) return badArguments("item is required");
    const title = str(a, "title");
    const body = str(a, "markdown");
    const full = r.owner + "/" + r.name;
    const names = await resolve(
      ctx,
      r.owner,
      r.name,
      number === undefined ? [] : mentionLogins(body, full),
    );
    if (isResult(names)) return names;
    const repoId = names.repo.id;
    const given = {
      item,
      ...(title !== undefined ? { title } : {}),
      ...(body !== undefined ? { body } : {}),
    };
    if (number !== undefined) {
      const made = await ctx.call("repo", (token) =>
        IssuesClient.promote(collab(ctx, token), repoId, number, {
          ...given,
          ...mentionsAmong(names, body, full),
        }),
      );
      if (made.path !== null) return promotedFile(ctx, names, made, made.path);
      const n = made.number ?? 0;
      return toolResult(
        false,
        {
          number: n,
          subject: "issue:" + String(n),
          page: pageOf(ctx, names, n, false),
        },
        "opened #" + String(n),
      );
    }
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
        ...given,
      }),
    );
    return promotedFile(ctx, names, written, written.path);
  },
};

export { board, promote, schema };
