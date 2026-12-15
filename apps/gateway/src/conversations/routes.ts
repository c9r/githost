// The conversations routes, relative to a repository (docs/API.md "Conversations"): one read layer
// over issue files (shape C, the record index) and database issues (issues/store.ts). Pull requests
// keep their own routes.
//
// Subrequests, besides authorize(): reads make one Repo DO call each. A file subject's write makes
// one Repo DO call for its target, then: a comment or a new issue, a commit (≤ 3, a taken name
// retried as the next); a change of fields, the file's blob from the engine and a commit (≤ 2 of
// each, a moved file re-read once). A database subject's write is its GitHub route's (issues/routes.ts).
// A board's columns: per round (≤ 2), a Repo DO call for the plan, one engine read of the schema
// file and the issues it moves, and a commit.
import { bodiesHtml, placeOf } from "../bodies";
import { cutText } from "../text-cut";
import { viewing } from "../push/presence";
import { codeEngine } from "../code/engine";
import {
  type CollabCtx,
  type Route,
  body,
  dispatch,
  fail,
  optStr,
  query,
  reply,
  str,
  strList,
} from "../issues/http";
import { issueRoutes } from "../issues/routes";
import type { CommitResult, FileEdit } from "../repo";
import {
  type Choices,
  judgeReach,
  parseReach,
  reachTrailers,
} from "../issues/reach";
import {
  commentPath,
  linkItem,
  commentText,
  frontFirst,
  issuePath,
  issueText,
  withFront,
} from "./shape";
import {
  PAGE,
  parseSubject,
  type SubjectFilter,
  type SubjectId,
} from "./model";
import { parentPath, placementFront } from "./new-issue";
import { SIMILAR, similarWithin } from "./read";
import {
  COLUMN_COLORS,
  columnDetails,
  type ColumnDetails,
  parseSchema,
  withStates,
} from "../repo/issue-schema";
import { columnsFile } from "../repo/record";

/** The subject a route names (one URL segment, percent-encoded), or 404. */
export function subjectOf(c: CollabCtx): SubjectId {
  const raw = c.params.subject ?? "";
  return (
    parseSubject(raw) ??
    fail(
      404,
      `no conversation ${raw}: a subject is file:<issue file path> or issue:<number>`,
    )
  );
}

const STATES = ["open", "closed", "all"] as const;

function filterOf(url: URL): SubjectFilter {
  const state = query(url, "state") ?? "open";
  const kind = query(url, "kind");
  const sort = query(url, "sort") ?? "updated";
  const cursor = Number(query(url, "cursor") ?? "0");
  if (!STATES.some((s) => s === state))
    fail(422, "state must be open, closed or all");
  if (kind !== undefined && kind !== "file" && kind !== "issue")
    fail(422, "kind must be file or issue");
  if (sort !== "updated" && sort !== "board")
    fail(422, "sort must be updated or board");
  if (!Number.isInteger(cursor) || cursor < 0 || cursor % PAGE !== 0)
    fail(422, "cursor must be a page's `next`");
  const milestone = query(url, "milestone");
  if (
    milestone !== undefined &&
    !/^(?:none|\*|[1-9][0-9]{0,9})$/.test(milestone)
  )
    fail(422, "milestone must be a number, none or *");
  return {
    state: state as SubjectFilter["state"],
    kind: kind as SubjectFilter["kind"],
    project: query(url, "project")?.replace(/^\/+|\/+$/g, ""),
    assignee: query(url, "assignee"),
    label: query(url, "label"),
    author: query(url, "author"),
    milestone,
    sort: sort as SubjectFilter["sort"],
    cursor,
  };
}

/** What the caller may do here: edit and move files, comment, triage (assignees, labels, state). */
function viewerOf(c: CollabCtx, id: SubjectId, branch: string | null) {
  if (id.kind === "issue")
    return {
      write: false,
      comment: c.can("issues:write"),
      triage: c.can("issues:triage"),
    };
  const ref = branch === null ? undefined : `refs/heads/${branch}`;
  // A path grant narrows it: a comment is a file beside the issue, in the same folder.
  const write =
    c.can("contents:write", ref) && c.paths.check([id.path], true, false).ok;
  return { write, comment: write, triage: write };
}

type Target = NonNullable<
  Awaited<ReturnType<CollabCtx["stub"]["conversationTarget"]>>
>;

/** A file subject's target, the caller allowed to write to its branch, or a refusal. */
async function writable(
  c: CollabCtx,
  to: { path: string } | { project: string },
  titles: string[] = [],
  parents: string[] = [],
): Promise<Target> {
  const t = await c.stub.conversationTarget(to, titles, parents);
  if (t === null)
    return fail(
      404,
      "path" in to
        ? `no issue at ${to.path}: an issue is a Markdown file in a project's issues/ folder`
        : `no project at ${to.project}: a project is a folder holding a STATUS.md or PLAN.md (or issues are turned off here: \`issues: []\`)`,
    );
  return allowed(c, t);
}

/** The caller may write to the target's branch: a push's permission, and no protection. */
function allowed(c: CollabCtx, t: Target): Target {
  if (!c.can("contents:write", t.ref))
    fail(403, `writing an issue file is a push: you may not push to ${t.ref}`);
  if (c.isProtected(t.ref))
    fail(422, `${t.ref} is protected: change its issues with a pull request`);
  return t;
}

const enc = new TextEncoder();

/**
 * One commit of `edits` as the caller, on the target's branch: compare-and-swap on each edit's
 * base. Its paths are platform's to allow first (a path grant, the hooks file): 403 naming them.
 */
async function commitAs(
  c: CollabCtx,
  t: Target,
  edits: FileEdit[],
  message: string,
  reach?: Choices,
): Promise<CommitResult> {
  const refused = c.paths.check(
    edits.map((e) => e.path),
    true,
    t.toDefault,
  );
  if (!refused.ok) return fail(refused.status, refused.reason);
  return c.stub.conversationCommit(c.actor, {
    ref: t.ref,
    expect: t.tip,
    edits,
    message: `${message}\n`,
    ...(reach !== undefined ? { reach } : {}),
  });
}

/** A new file at the first free name `name(n)` gives (n = 1, 2, 3): a name taken meanwhile is the next. */
async function create(
  c: CollabCtx,
  t: Target,
  name: (n: number) => string,
  content: string,
  message: string,
  reach?: Choices,
): Promise<{ path: string; commit: string }> {
  for (let n = 1; n <= 3; n++) {
    const path = name(n);
    const r = await commitAs(
      c,
      t,
      [{ path, content: enc.encode(content), base: null }],
      message,
      reach,
    );
    if ("ok" in r) return { path, commit: r.ok.commit };
    if (r.conflict?.paths.some((p) => p.path === path) !== true)
      return fail(r.status, r.error);
  }
  return fail(409, "the names for this file are taken: try again");
}

/** Issues one call opens, at most. */
export const BATCH = 20;

type NewIssue = {
  title: string;
  markdown: string;
  assignees: string[];
  labels: string[];
  /** One of the project's columns (new-issue.ts); the schema's first when absent. */
  state?: string | undefined;
  /** An issue file's path, from the top (new-issue.ts parentPath). */
  parent?: string | undefined;
};

function newIssue(v: Record<string, unknown>): NewIssue {
  const title = str(v.title, "title", 256).trim();
  if (title === "") fail(422, "title cannot be blank");
  return {
    title,
    markdown: optStr(v.markdown, "markdown") ?? "",
    assignees: names(v.assignees, "assignees") ?? [],
    labels: names(v.labels, "labels") ?? [],
    state: optStr(v.state, "state", 256),
    parent: ((p) => (p === undefined ? undefined : parentPath(p)))(
      optStr(v.parent, "parent", 1024),
    ),
  };
}

function newIssues(v: unknown): NewIssue[] {
  if (!Array.isArray(v) || v.length === 0 || v.length > BATCH)
    return fail(422, `issues must be a list of 1 to ${BATCH} issues`);
  return v.map((x: unknown) =>
    typeof x === "object" && x !== null && !Array.isArray(x)
      ? newIssue(x as Record<string, unknown>)
      : fail(422, "each of issues must be an object with a title"),
  );
}

/**
 * New files in one commit, each at the first free name its `name(n)` gives: a name taken meanwhile
 * (or by another file of the same commit) takes the next, in at most 3 commits.
 */
async function createMany(
  c: CollabCtx,
  t: Target,
  files: { name: (n: number) => string; content: string }[],
  message: string,
): Promise<{ paths: string[]; commit: string }> {
  const n = files.map(() => 1);
  for (let tries = 0; tries < 3; tries++) {
    // Two of these with one name: the later takes the next.
    const paths: string[] = [];
    files.forEach((f, i) => {
      let p = f.name(n[i] ?? 1);
      while (paths.includes(p)) {
        n[i] = (n[i] ?? 1) + 1;
        p = f.name(n[i] ?? 1);
      }
      paths.push(p);
    });
    const r = await commitAs(
      c,
      t,
      files.map((f, i) => ({
        path: paths[i] ?? "",
        content: enc.encode(f.content),
        base: null,
      })),
      message,
    );
    if ("ok" in r) return { paths, commit: r.ok.commit };
    const taken = new Set(r.conflict?.paths.map((p) => p.path) ?? []);
    if (!paths.some((p) => taken.has(p))) return fail(r.status, r.error);
    paths.forEach((p, i) => {
      if (taken.has(p)) n[i] = (n[i] ?? 1) + 1;
    });
  }
  return fail(409, "the names for these files are taken: try again");
}

/** The issue file at the branch's tip `tip`: its text and blob. */
async function fileAt(
  c: CollabCtx,
  t: Target,
  path: string,
  tip: string,
  /** What a 404 says: the issue by default. */
  missing?: string,
): Promise<{ text: string; oid: string }> {
  const res = await codeEngine(c.env, c.key, "blob", t.packs, {
    commit: tip,
    path,
  });
  if (res.status === 404) return fail(404, missing ?? `no issue at ${path}`);
  if (!res.ok) return fail(502, "engine error");
  const oid = res.headers.get("x-githost-oid") ?? "";
  if (!/^[0-9a-f]{40,64}$/.test(oid))
    return fail(502, "engine error: no blob id");
  return { text: await res.text(), oid };
}

/**
 * A comment's edit (`text`) or deletion (null), one commit as the caller: the comment file beside a
 * file subject's issue, named by its file name or its path; or a database comment, by its id. The
 * opening entry is the issue itself, edited as the issue, never here.
 */
async function changeEntry(
  c: CollabCtx,
  text: string | null,
): Promise<Response> {
  const id = subjectOf(c);
  const raw = c.params.entry ?? "";
  if (id.kind === "issue") {
    if (!/^\d{1,15}$/.test(raw))
      fail(404, `no comment ${raw} on issue ${id.number}`);
    if (text === null)
      await viaIssues(c, "DELETE", `/issues/comments/${raw}`, {});
    else
      await viaIssues(c, "PATCH", `/issues/comments/${raw}`, {
        // A row keeps the text as typed, as the issue's own comment route does: no file's newline.
        body: text.replace(/\n$/, ""),
      });
    return reply({ entry: raw, commit: null });
  }
  // A comment is a Markdown file directly in the folder named for its issue.
  const dir = id.path.replace(/\.md$/, "");
  const path = raw.includes("/") ? raw : `${dir}/${raw}`;
  if (
    !path.startsWith(`${dir}/`) ||
    path.slice(dir.length + 1).includes("/") ||
    !path.endsWith(".md")
  )
    fail(
      404,
      `no comment ${raw} on ${id.path}: a comment is a .md file in ${dir}/`,
    );
  const t = await writable(c, { path: id.path });
  let tip = t.tip ?? fail(404, `no issue at ${id.path}`);
  for (let tries = 0; tries < 2; tries++) {
    const { text: was, oid } = await fileAt(
      c,
      t,
      path,
      tip,
      `no comment at ${path}`,
    );
    if (text !== null && text === was)
      return reply({ entry: path, commit: null });
    const r = await commitAs(
      c,
      { ...t, tip },
      [
        {
          path,
          content: text === null ? null : enc.encode(text),
          base: oid,
        },
      ],
      `${text === null ? "Delete" : "Edit"} a comment on ${t.title}`,
    );
    if ("ok" in r) return reply({ entry: path, commit: r.ok.commit });
    // The file changed under us: read it again at the tip the commit found.
    if (r.conflict === undefined) return fail(r.status, r.error);
    tip = r.conflict.tip;
  }
  return fail(409, `${path} keeps changing: try again`);
}

/** A database subject's write: its GitHub route, as the caller, with `payload` as the body. */
const viaIssues = (
  c: CollabCtx,
  method: string,
  path: string,
  payload: Record<string, unknown>,
) => via(issueRoutes, c, method, path, payload);

/**
 * A numbered issue file's write through GitHub's issue routes (issues/routes.ts): its conversation
 * route, as the caller, with `payload` as the body; a refusal is thrown with its status.
 */
export const viaConversations = (
  c: CollabCtx,
  method: string,
  path: string,
  payload: Record<string, unknown>,
) => via(conversationRoutes, c, method, path, payload);

async function via(
  routes: Route[],
  c: CollabCtx,
  method: string,
  path: string,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const { params: _, ...base } = c;
  const req = new Request(c.req.url, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const res =
    (await dispatch(routes, method, path, { ...base, req })) ??
    fail(404, "not found");
  // A deletion answers 204, with no body.
  if (res.status === 204) return {};
  const v: unknown = await res.json();
  const o =
    typeof v === "object" && v !== null && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : {};
  if (!res.ok)
    fail(res.status, typeof o.message === "string" ? o.message : "refused");
  return o;
}

/** A column's value: a word or a few, on one line, as a front-matter value reads back the same. */
function columnValue(v: unknown, field: string): string {
  const s = str(v, field, 64).trim();
  if (s === "" || !/^[\p{L}\p{N}][\p{L}\p{N} _.-]*$/u.test(s))
    fail(
      422,
      `${field} must start with a letter or digit, then letters, digits, spaces, _ . or -`,
    );
  return s;
}

/**
 * A column's details from a request (PATCH …/board/columns/:value): each of `color`, `description`
 * and `limit` that's present, null clearing it. Absent ones stay as they are.
 */
function detailsIn(v: Record<string, unknown>): Partial<ColumnDetails> {
  const out: Partial<ColumnDetails> = {};
  if (v.color !== undefined)
    out.color =
      v.color === null
        ? null
        : (COLUMN_COLORS.find((k) => k === v.color) ??
          fail(
            422,
            `color must be one of ${COLUMN_COLORS.join(", ")}, or null`,
          ));
  if (v.description !== undefined) {
    const d =
      v.description === null
        ? ""
        : str(v.description, "description", 200).trim().replace(/\s+/g, " ");
    out.description = d === "" ? null : d;
  }
  if (v.limit !== undefined)
    out.limit =
      v.limit === null
        ? null
        : typeof v.limit === "number" &&
            Number.isInteger(v.limit) &&
            v.limit > 0 &&
            v.limit <= 10000
          ? v.limit
          : fail(422, "limit must be a whole number from 1 to 10000, or null");
  return out;
}

/** Files at a commit, read in one engine call (≤ 100): each one's blob and text, or null where none. */
async function filesAt(
  c: CollabCtx,
  packs: string[],
  tip: string,
  paths: string[],
): Promise<{ path: string; oid: string | null; text: string | null }[]> {
  const res = await codeEngine(c.env, c.key, "blobs", packs, {
    commit: tip,
    paths,
  });
  if (!res.ok) return fail(502, "engine error");
  const v: unknown = await res.json();
  const files: unknown[] =
    typeof v === "object" &&
    v !== null &&
    "files" in v &&
    Array.isArray(v.files)
      ? (v.files as unknown[])
      : [];
  return paths.map((path, i) => {
    const f: unknown = files[i];
    const o: Record<string, unknown> =
      typeof f === "object" && f !== null ? { ...f } : {};
    return {
      path,
      oid: typeof o.oid === "string" ? o.oid : null,
      text: typeof o.text === "string" ? o.text : null,
    };
  });
}

/**
 * A board's columns changed, in one commit as the caller on the project's branch: its schema
 * file's state values and their details (the project's own file, written out from the schema that
 * applies when it has none). An edit sets a column's details and may rename it, each issue in the
 * old column moved to the new name in the same commit (at most 50: more, and it's git's to do). A
 * column is deleted only when no issue is in it, and never the closed one. Compare-and-swap on
 * every file; a file changed meanwhile is read again once, then 409.
 */
async function changeColumns(
  c: CollabCtx,
  project: string,
  change:
    | { add: string; before: string | null }
    | { from: string; to: string | null; set: Partial<ColumnDetails> }
    | { remove: string },
): Promise<Response> {
  const where = project === "" ? "the root" : project;
  for (let tries = 0; tries < 2; tries++) {
    const t =
      (await c.stub.columnTarget(
        project,
        "from" in change
          ? change.from
          : "remove" in change
            ? change.remove
            : null,
      )) ??
      fail(
        404,
        `no project at ${project === "" ? "the root" : project}: a project is a folder holding a STATUS.md or PLAN.md (or issues are turned off here: \`issues: []\`)`,
      );
    if (!c.can("contents:write", t.ref))
      fail(403, `a board's columns are a commit: you may not push to ${t.ref}`);
    if (c.isProtected(t.ref))
      fail(422, `${t.ref} is protected: change its schema with a pull request`);
    const tip = t.tip ?? fail(404, `no branch ${t.ref}`);
    const { schema, folder, issues, more, elsewhere } = t.plan;
    const values = schema.state.values;
    // A rename: an edit whose name differs. Its issues move with it.
    const renamed =
      "from" in change && change.to !== null && change.to !== change.from
        ? { from: change.from, to: change.to }
        : null;
    let next: string[];
    if ("remove" in change) {
      const v = change.remove;
      if (!values.includes(v)) fail(404, `no column ${v}`);
      if (v === values.at(-1))
        fail(
          422,
          `${v} is the closed column: the last one closes an issue, so it can't be deleted. Add another after it first`,
        );
      const n = issues.length + elsewhere.count;
      if (n > 0 || more)
        fail(
          422,
          `${more ? `more than ${issues.length} issues are` : n === 1 ? "an issue is" : `${n} issues are`} in ${v}: move ${n === 1 && !more ? "it" : "them"} to another column first`,
        );
      next = values.filter((x) => x !== v);
    } else if ("add" in change) {
      if (values.includes(change.add))
        fail(422, `${change.add} is already a column`);
      // Before the closed one by default: the last value closes an issue, and stays last.
      const at =
        change.before !== null
          ? values.indexOf(change.before)
          : Math.max(0, values.length - 1);
      if (at < 0)
        fail(422, `no column ${change.before ?? ""} to put it before`);
      next = [...values.slice(0, at), change.add, ...values.slice(at)];
    } else if (renamed === null) {
      if (!values.includes(change.from)) fail(404, `no column ${change.from}`);
      next = values;
    } else {
      if (!values.includes(change.from)) fail(404, `no column ${change.from}`);
      if (values.includes(renamed.to))
        fail(422, `${renamed.to} is already a column`);
      if (elsewhere.count > 0) {
        const shown = elsewhere.branches.slice(0, 3).join(", ");
        const others =
          elsewhere.branches.length > 3
            ? ` and ${elsewhere.branches.length - 3} more`
            : "";
        fail(
          422,
          `${elsewhere.count} ${elsewhere.count === 1 ? "issue" : "issues"} in ${change.from} ${elsewhere.count === 1 ? "is" : "are"} on ${shown}${others}: a rename here would leave ${elsewhere.count === 1 ? "it" : "them"} in ${change.from}. Rename it there too, or with git`,
        );
      }
      if (more)
        fail(
          422,
          `more than ${issues.length} issues are in ${change.from}: rename it with git, or move some out first`,
        );
      next = values.map((v) => (v === renamed.from ? renamed.to : v));
    }
    // The project's own file: the one it reads, when that's in its issue folder; else a new
    // schema.yaml there, from the schema that applies (the default, or a file above it).
    const path = columnsFile(project, folder, schema);
    const [file, ...moved] = await filesAt(c, t.packs, tip, [path, ...issues]);
    if (file === undefined) return fail(502, "engine error");
    const base =
      (path === schema.source ? file.text : schema.text) ??
      fail(422, `${path} is too large to rewrite here: change it with git`);
    // The columns' details as the file being rewritten has them: renamed with their column, gone
    // with it, set where an edit sets them.
    const read = parseSchema(path, base);
    const details =
      "schema" in read
        ? columnDetails(read.schema, schema.state.key)
        : new Map<string, ColumnDetails>();
    if ("from" in change) {
      const was = details.get(change.from) ?? {
        color: null,
        description: null,
        limit: null,
      };
      details.delete(change.from);
      details.set(renamed?.to ?? change.from, { ...was, ...change.set });
    }
    const text =
      withStates(path, base, schema.state.key, next, details) ??
      fail(422, `${path} doesn't read as a schema: fix it with git first`);
    const edits: FileEdit[] = [
      { path, content: enc.encode(text), base: file.oid },
    ];
    if (renamed !== null)
      for (const f of moved) {
        // Gone since the index read it: nothing to move.
        if (f.oid === null) continue;
        const was =
          f.text ??
          fail(
            422,
            `${f.path} is too large to rewrite here: rename the column with git`,
          );
        if (frontFirst(was, schema.state.key) !== renamed.from) continue;
        edits.push({
          path: f.path,
          content: enc.encode(
            withFront(was, { [schema.state.key]: renamed.to }),
          ),
          base: f.oid,
        });
      }
    const refused = c.paths.check(
      edits.map((e) => e.path),
      true,
      t.toDefault,
    );
    if (!refused.ok) return fail(refused.status, refused.reason);
    const r = await c.stub.conversationCommit(c.actor, {
      ref: t.ref,
      expect: tip,
      edits,
      message: columnsMessage(change, renamed, where),
    });
    if ("ok" in r)
      return reply(
        {
          project,
          schema: path,
          columns: next,
          moved: edits.length - 1,
          commit: r.ok.commit,
        },
        "add" in change ? 201 : 200,
      );
    if (r.conflict === undefined) return fail(r.status, r.error);
  }
  return fail(409, "the schema or its issues keep changing: try again");
}

/** A column change's commit message: what a reader of the history needs, in a line. */
function columnsMessage(
  change:
    | { add: string; before: string | null }
    | { from: string; to: string | null; set: Partial<ColumnDetails> }
    | { remove: string },
  renamed: { from: string; to: string } | null,
  where: string,
): string {
  if ("add" in change)
    return `Add the ${change.add} column to ${where}'s board\n`;
  if ("remove" in change)
    return `Delete the ${change.remove} column from ${where}'s board\n`;
  if (renamed !== null)
    return `Rename the ${renamed.from} column to ${renamed.to} on ${where}'s board\n`;
  const keys = Object.keys(change.set);
  if (keys.length === 1 && change.set.limit !== undefined)
    return change.set.limit === null
      ? `Remove the ${change.from} column's limit on ${where}'s board\n`
      : `Limit the ${change.from} column to ${change.set.limit} on ${where}'s board\n`;
  return `Edit the ${change.from} column's details on ${where}'s board\n`;
}

/** `?project=`: a project's path, the root's when empty; a trailing slash is ignored. */
const projectOf = (url: URL): string =>
  (query(url, "project") ?? "").replace(/^\/+|\/+$/g, "");

const STATE = (v: unknown): "open" | "closed" | undefined =>
  v === undefined
    ? undefined
    : v === "open" || v === "closed"
      ? v
      : fail(422, "state must be open or closed");

const names = (v: unknown, field: string): string[] | undefined =>
  v === undefined ? undefined : strList(v, field);

export const conversationRoutes: Route[] = [
  {
    // A board's new column: its schema file's state values, one commit as the caller.
    method: "POST",
    pattern: "/board/columns",
    action: "issues:read",
    async handler(c) {
      const v = await body(c.req);
      const add = columnValue(v.value, "value");
      const before =
        v.before === undefined || v.before === null
          ? null
          : str(v.before, "before", 64);
      return changeColumns(c, projectOf(c.url), { add, before });
    },
  },
  {
    // A column edited: renamed (`value`, the issues in it moved too) and its color, description
    // and limit set (null clears one), in one commit of the schema file as the caller.
    method: "PATCH",
    pattern: "/board/columns/:value",
    action: "issues:read",
    async handler(c) {
      const v = await body(c.req);
      const to = v.value === undefined ? null : columnValue(v.value, "value");
      const set = detailsIn(v);
      if (to === null && Object.keys(set).length === 0)
        fail(422, "send value, color, description or limit");
      return changeColumns(c, projectOf(c.url), {
        from: c.params.value ?? "",
        to,
        set,
      });
    },
  },
  {
    // A column deleted: its value gone from the schema file, one commit as the caller. Only an
    // empty one, and never the closed one.
    method: "DELETE",
    pattern: "/board/columns/:value",
    action: "issues:read",
    async handler(c) {
      return changeColumns(c, projectOf(c.url), {
        remove: c.params.value ?? "",
      });
    },
  },
  {
    // Issue files and database issues together: the Issues tab, For you, MCP `issues`.
    method: "GET",
    pattern: "/conversations",
    action: "issues:read",
    async handler(c) {
      // `similar=<title>`: the open issue files like a title being typed (the New issue form's
      // hint), in place of the list. The same one Repo DO read.
      const like = query(c.url, "similar");
      if (like !== undefined) {
        if (!c.can("contents:read")) return reply({ similar: [] });
        return reply({ similar: await c.stub.similarTo(like.slice(0, 256)) });
      }
      return reply(await c.stub.subjects(filterOf(c.url)));
    },
  },
  {
    // One conversation page: its subject, its entries (the opening first) and its events.
    method: "GET",
    pattern: "/conversations/:subject",
    action: "issues:read",
    async handler(c) {
      const id = subjectOf(c);
      if (id.kind === "file" && !c.can("contents:read")) fail(404, "not found");
      const cursor = query(c.url, "cursor") ?? "";
      // The first page is someone looking at the subject: their Inbox holds its pushes meanwhile
      // (push/presence.ts), one call beside the read. Later pages are the same look.
      const [r] = await Promise.all([
        c.stub.conversation(id, cursor),
        cursor === ""
          ? id.kind === "file"
            ? viewing(c, "File", id.path)
            : viewing(c, "Issue", id.number)
          : undefined,
      ]);
      if (r === null)
        return fail(
          404,
          id.kind === "file"
            ? `no issue at ${id.path}: an issue is a Markdown file in a project's issues/ folder`
            : `no issue ${id.number}`,
        );
      // Each entry's Markdown as HTML, as a database comment's body_html (../bodies.ts): at most
      // 3 more subrequests, whatever the page holds. Without the renderer, the text alone.
      const html = await bodiesHtml(
        placeOf(c),
        r.entries.map((e) => e.markdown),
      ).catch((): (string | undefined)[] => []);
      r.entries.forEach((e, i) => {
        const h = html[i];
        if (h !== undefined) e.body_html = h;
      });
      return reply({ ...r, viewer: viewerOf(c, id, r.subject.branch) });
    },
  },
  {
    // Open an issue, or several in one commit (`issues`): issue files in the project's issues
    // folder (made by the same commit when there's none yet), else, where `issues: []` turns
    // issue files off, one database issue. Each answer lists open issues like it (`similar`): a hint.
    method: "POST",
    pattern: "/conversations",
    action: "issues:read",
    async handler(c) {
      const v = await body(c.req);
      const batch = v.issues !== undefined;
      const items = batch ? newIssues(v.issues) : [newIssue(v)];
      const project = optStr(v.project, "project", 1024)?.replace(
        /^\/+|\/+$/g,
        "",
      );
      const titles = items.map((i) => i.title);
      const parents = [
        ...new Set(
          items.flatMap((i) => (i.parent === undefined ? [] : [i.parent])),
        ),
      ];
      const t =
        project === undefined
          ? await c.stub.conversationTarget({ project: "" }, titles, parents)
          : await writable(c, { project }, titles, parents);
      if (t === null) {
        if (batch)
          return fail(
            422,
            "several issues in one call are issue files, and issue files are turned off in this repository (`issues: []` in .githost/config): open them one at a time",
          );
        const [one] = items;
        if (one === undefined) return fail(422, "no issue");
        if (one.state !== undefined || one.parent !== undefined)
          return fail(
            422,
            "state and parent place an issue file, and issue files are turned off in this repository (`issues: []` in .githost/config)",
          );
        const o = await viaIssues(c, "POST", "/issues", {
          title: one.title,
          body: one.markdown,
          assignees: one.assignees,
          labels: one.labels,
        });
        return reply(
          { subject: `issue:${String(o.number)}`, commit: null, similar: [] },
          201,
        );
      }
      const at = project === undefined ? allowed(c, t) : t;
      const dir = at.dir ?? "issues";
      const made = await createMany(
        c,
        at,
        items.map((i) => ({
          name: (n: number) => issuePath(dir, i.title, n),
          content: issueText(i.title, i.markdown, {
            ...placementFront(i, at),
            assignees: i.assignees,
            labels: i.labels,
          }),
        })),
        items.length === 1
          ? `Issue: ${items[0]?.title ?? ""}`
          : cutText(`Issues: ${items.map((i) => i.title).join("; ")}`, 200),
      );
      const subjects = made.paths.map((p) => `file:${p}`);
      // A batch checks itself: earlier issues in it whose titles match come first.
      const within = similarWithin(
        items.map((it, i) => ({
          title: it.title,
          path: made.paths[i] ?? "",
          project: project ?? "",
        })),
      );
      const similar = t.similar.map((s, i) =>
        [...(within[i] ?? []), ...s].slice(0, SIMILAR),
      );
      return reply(
        batch
          ? { subjects, commit: made.commit, similar }
          : {
              subject: subjects[0],
              commit: made.commit,
              similar: similar[0] ?? [],
            },
        201,
      );
    },
  },
  {
    // A comment: a new file beside a file subject's issue, or a database issue's comment.
    method: "POST",
    pattern: "/conversations/:subject/entries",
    action: "issues:read",
    async handler(c) {
      const id = subjectOf(c);
      const v = await body(c.req);
      const markdown = str(v.markdown, "markdown");
      if (markdown.trim() === "") fail(422, "markdown cannot be blank");
      // How each mentioned agent hears it (issues/reach.ts): judged where it's written.
      const asked = parseReach(v.reach);
      if (typeof asked === "string") return fail(422, asked);
      if (id.kind === "issue") {
        const o = await viaIssues(c, "POST", `/issues/${id.number}/comments`, {
          body: markdown,
          ...(Object.keys(asked).length > 0 ? { reach: asked } : {}),
        });
        return reply({ entry: String(o.id), commit: null }, 201);
      }
      const t = await writable(c, { path: id.path });
      const now = new Date();
      const reach = judgeReach(markdown, asked, c.can("contents:write"));
      const trailers = reachTrailers(reach);
      const made = await create(
        c,
        t,
        (n) => commentPath(id.path, c.actor.name, now, n),
        commentText(markdown),
        `Comment on ${t.title}${trailers === "" ? "" : `\n\n${trailers}`}`,
        reach,
      );
      return reply({ entry: made.path, commit: made.commit }, 201);
    },
  },
  {
    // A comment edited: its file rewritten as the caller, or a database comment's body.
    method: "PATCH",
    pattern: "/conversations/:subject/entries/:entry",
    action: "issues:read",
    async handler(c) {
      const v = await body(c.req);
      const markdown = str(v.markdown, "markdown");
      if (markdown.trim() === "") fail(422, "markdown cannot be blank");
      return changeEntry(c, commentText(markdown));
    },
  },
  {
    // A comment deleted: its file removed as the caller, or a database comment.
    method: "DELETE",
    pattern: "/conversations/:subject/entries/:entry",
    action: "issues:read",
    async handler(c) {
      return changeEntry(c, null);
    },
  },
  {
    // State, assignees and labels: a file subject's front matter, set in place; a database issue's fields.
    method: "PATCH",
    pattern: "/conversations/:subject",
    action: "issues:read",
    async handler(c) {
      const id = subjectOf(c);
      const v = await body(c.req);
      const state = STATE(v.state);
      const assignees = names(v.assignees, "assignees");
      const labels = names(v.labels, "labels");
      if (id.kind === "issue") {
        await viaIssues(c, "PATCH", `/issues/${id.number}`, {
          ...(state !== undefined ? { state } : {}),
          ...(assignees !== undefined ? { assignees } : {}),
          ...(labels !== undefined ? { labels } : {}),
        });
        return reply({ subject: `issue:${id.number}`, commit: null });
      }
      const t = await writable(c, { path: id.path });
      let tip = t.tip ?? fail(404, `no issue at ${id.path}`);
      for (let tries = 0; tries < 2; tries++) {
        const { text, oid } = await fileAt(c, t, id.path, tip);
        const set: Record<string, string | string[] | undefined> = {
          ...(assignees !== undefined ? { assignees } : {}),
          ...(labels !== undefined ? { labels } : {}),
        };
        if (state === "closed")
          set[t.column] =
            t.closed ??
            fail(
              422,
              `the schema of ${id.path} lists no ${t.column} values, so none closes it`,
            );
        // Reopening sets the first state value, as a new issue gets (todo by default); without
        // one in the schema, the state is left as it is.
        else if (
          state === "open" &&
          t.closed !== null &&
          t.opened !== null &&
          frontFirst(text, t.column) === t.closed
        )
          set[t.column] = t.opened;
        const next = withFront(text, set);
        if (next === text)
          return reply({ subject: `file:${id.path}`, commit: null });
        const verb =
          state === "closed" ? "Close" : state === "open" ? "Reopen" : "Update";
        const r = await commitAs(
          c,
          { ...t, tip },
          [{ path: id.path, content: enc.encode(next), base: oid }],
          `${verb} ${t.title}`,
        );
        if ("ok" in r)
          return reply({ subject: `file:${id.path}`, commit: r.ok.commit });
        // The file changed under us: read it again at the tip the commit found.
        if (r.conflict === undefined) return fail(r.status, r.error);
        tip = r.conflict.tip;
      }
      return fail(409, `${id.path} keeps changing: try again`);
    },
  },
  {
    // A checklist item made a child issue: the child's file with its parent named, and the item
    // made a link to it, in one commit as the caller.
    method: "POST",
    pattern: "/conversations/:subject/promote",
    action: "issues:read",
    async handler(c) {
      const id = subjectOf(c);
      const v = await body(c.req);
      const item = str(v.item, "item", 1024).trim();
      if (item === "") fail(422, "item cannot be blank");
      const title = (optStr(v.title, "title", 256) ?? item).trim();
      if (title === "") fail(422, "title cannot be blank");
      const markdown = optStr(v.markdown, "markdown") ?? "";
      if (id.kind === "issue")
        return fail(
          422,
          "only an issue file's checklist items become child issues: a child names its parent with parent: in its file",
        );
      const t = await writable(c, { path: id.path });
      let tip = t.tip ?? fail(404, `no issue at ${id.path}`);
      const slash = id.path.lastIndexOf("/");
      const dir = id.path.slice(0, slash);
      const parent = id.path.slice(slash + 1);
      let n = 1;
      for (let tries = 0; tries < 2; tries++) {
        const { text, oid } = await fileAt(c, t, id.path, tip);
        const child = issuePath(dir, title, n);
        const linked =
          linkItem(text, item, child.slice(slash + 1)) ??
          fail(422, `${id.path} has no unticked checklist item "${item}"`);
        const r = await commitAs(
          c,
          { ...t, tip },
          [
            {
              path: child,
              content: enc.encode(
                issueText(title, markdown, {
                  ...(t.opened === null ? {} : { [t.column]: t.opened }),
                  [t.parent]: parent,
                }),
              ),
              base: null,
            },
            { path: id.path, content: enc.encode(linked), base: oid },
          ],
          `Issue: ${title}, from ${t.title}`,
        );
        if ("ok" in r)
          return reply({ subject: `file:${child}`, commit: r.ok.commit }, 201);
        if (r.conflict === undefined) return fail(r.status, r.error);
        // The child's name was taken, or the parent changed: try the next name at the new tip.
        if (r.conflict.paths.some((p) => p.path === child)) n++;
        tip = r.conflict.tip;
      }
      return fail(409, `${id.path} keeps changing: try again`);
    },
  },
];
