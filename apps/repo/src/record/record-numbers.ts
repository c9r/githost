// Issue files by number (docs/api/issues.md, "Numbers for issue files"). A file takes its number
// from the repository's one sequence, and people and agents are shown it, so it works wherever an
// issue's number does: the issues routes answer here when their number (or comment id) is a file's,
// with the same values (Issues.Val, Issues.CommentVal) and `file` naming the file. Every front
// reads those routes, so none needs a second way to ask.
//
// What differs is the file's nature. Reading one is reading the repository (contents:read), and
// writing is a commit by the caller (contents:write, record-writes.ts). A file has no lock,
// reactions, milestone or edit history of ours, and its title and text change by a commit: those
// are refused (422) and say where the file is.
//
// Subrequests: can() ≤ 2; a read then names the people in front matter (≤ 2, record-people.ts) and a
// list its filters' logins (1). A write is one record write (record-routes.ts), read back.
import type { SqlStorage } from "@cloudflare/workers-types";
import { HttpError } from "@githost/lib/http-error";
import * as IssuesReach from "../issues/issues-reach.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import * as Issues from "../issues/issues.ts";
import { allows, can, type Answer as CanAnswer } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import * as RecordFeed from "./record-feed.ts";
import * as RecordPeople from "./record-people.ts";
import * as RecordOps from "./record-ops.ts";
import * as RecordSql from "./record-sql.ts";
import * as RecordWrites from "./record-writes.ts";
import * as Record_ from "./record.ts";

/** A numbered file's number and path: what the issues routes hand here. */
interface Numbered {
  readonly number: number;
  readonly path: string;
}

const ALLOWED: Issues.Allowance = { allowed: true, reason: null, hint: null };

const refused = (
  reason: string,
  hint: string | null = null,
): Issues.Allowance => ({ allowed: false, reason, hint });

function gone(what: string): never {
  throw new HttpError({
    status: 404,
    type: "not-found",
    message: what + " not found",
  });
}

/** What a file can't take: said with where it is, so the caller can change it there. */
function notOfAFile(f: Numbered, what: string): never {
  throw new HttpError({
    status: 422,
    type: "validation",
    message: `#${String(f.number)} is the issue file ${f.path}: ${what}`,
  });
}

/** The issue file holding `number`, if one does. */
function fileAt(sql: SqlStorage, number: number): Numbered | undefined {
  const path = IssuesSql.selectFilePath(sql, number);
  return path === undefined ? undefined : { number, path };
}

// ---- as the issues aspect's values ----

/** Front matter's list of names, each once: `labels: bug` and `labels: [bug]` alike. */
function labelNames(front: Record_.Front): string[] {
  const v = front["labels"];
  const list = v === undefined ? [] : typeof v === "string" ? [v] : v;
  return [...new Set(list.map((l) => l.trim()).filter((l) => l !== ""))];
}

/** A file's text without its title's heading, which is the issue's `title`. */
const withoutHeading = (body: string): string =>
  body.replace(/^\s*#[ \t]+[^\n]*\n?/, "").trim();

/** How each of `projects`' own schemas says an issue file is closed. */
function closedBy(
  sql: SqlStorage,
  projects: readonly string[],
): RecordSql.ClosedBy[] {
  const folder = RecordOps.issuesFolderOf(sql);
  return projects.map((project) => {
    const { key, closed } = RecordOps.issueKeysOf(sql, project, folder).state;
    // JSON paths have no escape for a quote: no schema's key holds one that a file could match.
    return { project, path: `$."${key.replaceAll('"', "")}"`, closed };
  });
}

function projectOf(sql: SqlStorage, path: string): string {
  return (
    RecordSql.selectFileRow(sql, "record_files", path)?.project ?? gone("issue")
  );
}

function rowAt(sql: SqlStorage, path: string): RecordSql.NumberedRow {
  const [by] = closedBy(sql, [projectOf(sql, path)]);
  return (
    (by === undefined ? undefined : RecordSql.selectNumbered(sql, by, path)) ??
    gone("issue")
  );
}

const whoOf = (json: string | null): Record_.Who | null =>
  json === null ? null : (JSON.parse(json) as Record_.Who);

const actorOf = (who: Record_.Who | null): Repo.Actor => ({
  accountId: who?.accountId ?? Issues.NOBODY,
  ownerId: null,
});

/**
 * Rows as issues. The names their front matter assigns are looked up together; those with no
 * account, or past the lookup's bound, stay in `file.assignees` alone. 0 to 2 subrequests.
 */
async function issuesOf(
  context: Repo.Context,
  rows: readonly RecordSql.NumberedRow[],
): Promise<Issues.Val[]> {
  const { sql, entity } = context;
  const read = rows.map((r) => {
    const front = RecordFeed.frontOf(r.front);
    return { r, front, assignees: RecordOps.assigneesOf(front) };
  });
  const people = await RecordPeople.people(
    context,
    [],
    read.flatMap((x) => x.assignees),
  );
  return read.map(({ r, front, assignees }) => {
    const author = whoOf(r.added_by);
    const closed = r.is_closed !== 0;
    return {
      repoId: entity.repoId,
      number: r.number,
      title: r.title,
      body: withoutHeading(r.body),
      author: actorOf(author),
      isPull: false,
      authorRelation: "collaborator",
      state: closed ? "closed" : "open",
      stateReason: closed ? "completed" : null,
      locked: false,
      lockReason: null,
      labels: labelNames(front).map(
        (name) =>
          // The repository's label of that name, for its color; a file's own has the default one.
          IssuesSql.selectLabelByName(sql, entity.repoId, name) ?? {
            repoId: entity.repoId,
            labelId: 0,
            name,
            color: "ededed",
            description: null,
            isDefault: false,
          },
      ),
      assignees: [
        ...new Set(assignees.flatMap((n) => people.account(n) ?? [])),
      ],
      milestone: null,
      comments: r.comment_count,
      reactions: IssuesSql.noReactions(),
      createdAt: r.added_at ?? r.changed_at ?? 0,
      updatedAt: r.active_at,
      closedAt: null,
      closedBy: null,
      mergedAt: null,
      version: r.oid ?? "0",
      file: {
        path: r.path,
        branch: r.branch,
        author: author?.name ?? null,
        assignees,
        truncated: r.body_truncated !== 0,
      },
    };
  });
}

async function issueAt(
  context: Repo.Context,
  path: string,
): Promise<Issues.Val> {
  const [issue] = await issuesOf(context, [rowAt(context.sql, path)]);
  return issue ?? gone("issue");
}

/** A comment file as a comment on issue `number`. */
function commentOf(
  repoId: number,
  number: number,
  r: RecordSql.ListedRow,
): Issues.CommentVal {
  const author = whoOf(r.added_by);
  const reach = IssuesReach.marksOf(r.comment_reach);
  const edited = r.added_sha !== r.changed_sha ? r.changed_at : null;
  return {
    repoId,
    commentId: r.comment_id ?? 0,
    issue: number,
    author: actorOf(author),
    body: r.body.trim(),
    authorRelation: "collaborator",
    reactions: IssuesSql.noReactions(),
    createdAt: r.added_at ?? r.changed_at ?? 0,
    updatedAt: edited,
    version: r.oid ?? "0",
    ...(reach.length > 0 ? { reach } : {}),
    file: {
      path: r.path,
      branch: r.branch,
      author: author?.name ?? null,
      assignees: [],
      truncated: r.body_truncated !== 0,
    },
  };
}

/** A file's comments from `offset`, oldest first, at most `limit`. */
function commentsAt(
  context: Repo.Context,
  f: Numbered,
  offset: number,
  limit: number,
): Issues.CommentVal[] {
  return limit <= 0
    ? []
    : RecordSql.selectComments(context.sql, f.path, limit, offset).map((r) =>
        commentOf(context.entity.repoId, f.number, r),
      );
}

/** A page of a file's comments: the cursor is how many came before it. */
function commentPage(
  context: Repo.Context,
  f: Numbered,
  offset: number,
  limit: number,
): Repo.Page<Issues.CommentVal> {
  const found = commentsAt(context, f, offset, limit + 1);
  return {
    items: found.slice(0, limit),
    next: found.length > limit ? String(offset + limit) : null,
  };
}

const asItem = (comment: Issues.CommentVal): Issues.TimelineItem => ({
  kind: "comment",
  comment,
});

/** Where a timeline resumes after `comments`, which end at `offset`. */
function timelineCursor(
  comments: readonly Issues.CommentVal[],
  offset: number,
): string | null {
  const last = comments.at(-1);
  return last === undefined
    ? null
    : `${String(last.createdAt)}.c.${String(last.commentId)}.${String(offset)}`;
}

/**
 * A file's timeline window, its comments (what changed in the file is its history, git's): the
 * head, the tail and the slice asked for, as IssuesSql.selectTimelineWindow cuts an issue's. A
 * comment file's text is kept to 16 KiB, so a window stays well within Issues.TIMELINE_BYTES.
 */
function windowOf(
  context: Repo.Context,
  f: Numbered,
  params: Issues.PageParams,
): Issues.TimelineWindow {
  const total = RecordSql.countComments(context.sql, f.path);
  const head = commentsAt(context, f, 0, Issues.TIMELINE_HEAD);
  const tailFrom = Math.max(head.length, total - Issues.TIMELINE_TAIL);
  const tail = commentsAt(context, f, tailFrom, total - tailFrom);
  const from =
    params.timelineAfter === undefined
      ? params.timelineFrom
      : Issues.parseTimelineCursor(params.timelineAfter)?.offset;
  // From where the caller asked, up to the tail (a slice asked for past it reads to the end).
  const start = Math.min(from ?? 0, total);
  const end = Math.min(
    start + Issues.TIMELINE_SLICE,
    start < tailFrom ? tailFrom : total,
  );
  const middle =
    from === undefined ? null : commentsAt(context, f, start, end - start);
  return {
    total,
    head: head.map(asItem),
    headNext: head.length < tailFrom ? timelineCursor(head, head.length) : null,
    middle:
      middle === null
        ? null
        : {
            from: start,
            items: middle.map(asItem),
            next: end < tailFrom ? timelineCursor(middle, end) : null,
          },
    tailFrom,
    tail: tail.map(asItem),
  };
}

// ---- who may ----

/** can() for a write to the default branch, where the record's writes commit. */
const writer = (access: Repo.ContextAccess): Promise<CanAnswer> =>
  can(access, "contents:write", {
    ref: "refs/heads/" + access.context.entity.defaultBranch,
  });

/** What can() answers, or null when it refuses; anything else it throws is a failure. */
async function ifAllowed<T>(asked: Promise<T>): Promise<T | null> {
  try {
    return await asked;
  } catch (error) {
    if (error instanceof HttpError && error.status < 500) return null;
    throw error;
  }
}

/** What the caller may do on a file's page: writing the repository is all of it. ≤ 1 subrequest. */
async function viewerOf(
  access: Repo.ContextAccess,
  reader: CanAnswer,
): Promise<Issues.Viewer> {
  const { accountId } = reader.subject;
  const write =
    accountId === null
      ? refused("You're not signed in.", "Sign in to take part.")
      : (await ifAllowed(writer(access))) === null
        ? refused(
            "This issue is a file: changing it takes write access to the repository.",
            "Ask a maintainer for write access.",
          )
        : ALLOWED;
  return {
    account: accountId,
    role: reader.role,
    can: {
      comment: write,
      close: write,
      triage: write,
      edit: refused("This issue is a file: edit it in the repository."),
      lock: refused("This issue is a file, which can't be locked."),
      react: refused("This issue is a file, which takes no reactions."),
    },
    reactions: [],
  };
}

// ---- the issues routes, for a file ----

async function read(
  access: Repo.ContextAccess,
  f: Numbered,
): Promise<Issues.Val> {
  await can(access, "contents:read");
  return issueAt(access.context, f.path);
}

/** `GET /issues/:n/page`. */
async function page(
  access: Repo.ContextAccess,
  f: Numbered,
  params: Issues.PageParams,
): Promise<Issues.PageRead> {
  const reader = await can(access, "contents:read");
  const { context } = access;
  const viewer = await viewerOf(access, reader);
  const issue = await issueAt(context, f.path);
  return {
    issue,
    viewer,
    timeline: windowOf(context, f, params),
    labels: { items: [], total: 0 },
    milestones: { items: [], total: 0 },
  };
}

/** `GET /issues/:n/comments`, a page or its `last` N. */
async function comments(
  access: Repo.ContextAccess,
  f: Numbered,
  q:
    | { readonly offset: number; readonly limit: number }
    | { readonly last: number },
): Promise<Repo.Page<Issues.CommentVal>> {
  await can(access, "contents:read");
  const { context } = access;
  if ("limit" in q) return commentPage(context, f, q.offset, q.limit);
  const total = RecordSql.countComments(context.sql, f.path);
  return {
    items: commentsAt(context, f, Math.max(0, total - q.last), q.last),
    next: null,
  };
}

/** `GET /issues/:n/timeline`. */
async function timeline(
  access: Repo.ContextAccess,
  f: Numbered,
  offset: number,
  limit: number,
): Promise<Repo.Page<Issues.TimelineItem>> {
  await can(access, "contents:read");
  const { items, next } = commentPage(access.context, f, offset, limit);
  return {
    items: items.map(asItem),
    next: next === null ? null : timelineCursor(items, offset + items.length),
  };
}

/** `POST /issues/:n/comments`: a comment file beside the issue's. */
async function comment(
  access: Repo.ContextAccess,
  f: Numbered,
  post: {
    readonly body: string;
    readonly mentions: readonly Repo.AccountId[];
    readonly reach: Issues.ReachChoices;
  },
  now: number,
): Promise<Issues.CommentVal> {
  const answer = await writer(access);
  const { path } = await RecordWrites.comment(
    access,
    answer,
    { issue: f.path, ...post },
    now,
  );
  return commentAt(access.context, path);
}

function commentAt(context: Repo.Context, path: string): Issues.CommentVal {
  const row = RecordSql.selectListed(context.sql, path);
  const number =
    row?.issue === undefined || row.issue === null
      ? undefined
      : IssuesSql.selectFileNumber(context.sql, row.issue);
  return row === undefined || number === undefined
    ? gone("comment")
    : commentOf(context.entity.repoId, number, row);
}

/** What an edit by number may set: a list of names given whole, or added to or taken from. */
interface Change {
  readonly state?: Issues.State | undefined;
  readonly labels?: ((now: readonly string[]) => readonly string[]) | undefined;
  readonly assignees?:
    | {
        readonly accounts: readonly Repo.AccountId[];
        readonly how: "set" | "add" | "remove";
      }
    | undefined;
}

/**
 * The file's front matter changed in one commit, and the issue as it reads after. A state that's
 * already so is left as written: a file in progress is open, and opening it doesn't move it back.
 */
async function change(
  access: Repo.ContextAccess,
  f: Numbered,
  c: Change,
  now: number,
): Promise<Issues.Val> {
  const answer = await writer(access);
  const { context } = access;
  const { sql, ports } = context;
  const row = rowAt(sql, f.path);
  if (row.oid === null) return gone("issue");
  const front = RecordFeed.frontOf(row.front);
  const closed = row.is_closed !== 0;
  const keys = RecordOps.issueKeysOf(
    sql,
    projectOf(sql, f.path),
    RecordOps.issuesFolderOf(sql),
  );
  const state =
    c.state === undefined || (c.state === "closed") === closed
      ? undefined
      : c.state === "closed"
        ? keys.state.closed
        : keys.state.open;
  let assignees: string[] | undefined;
  if (c.assignees !== undefined) {
    const { accounts, how } = c.assignees;
    const was = RecordOps.assigneesOf(front);
    const ids = new Set(accounts);
    if (how === "remove") {
      // A name written bare (`builder`) is the same assignee as its login (`owner/builder`).
      const people = await RecordPeople.people(context, [], was);
      assignees = was.filter((n) => {
        const id = people.account(n);
        return id === null || !ids.has(id);
      });
    } else {
      // The owner's login with theirs, in one read: an agent of the owner's may be there bare.
      const { ownerId } = context.entity;
      const logins = await ports.directory.logins([
        ...new Set([...accounts, ownerId]),
      ]);
      const named = accounts.flatMap((id) => logins.get(id) ?? []);
      const added = new Set(named.map((n) => n.toLowerCase()));
      const owner = logins.get(ownerId)?.toLowerCase();
      const others = was.filter((n) => {
        const name = n.toLowerCase();
        return !added.has(name) && !added.has(String(owner) + "/" + name);
      });
      assignees = how === "set" ? named : [...others, ...named];
    }
  }
  const labels = c.labels?.(labelNames(front));
  if (state !== undefined || assignees !== undefined || labels !== undefined)
    await RecordWrites.editIssue(
      access,
      answer,
      { path: f.path, base: row.oid, state, assignees, labels },
      now,
    );
  return issueAt(context, f.path);
}

/** `PATCH /issues/:n`. */
function edit(
  access: Repo.ContextAccess,
  f: Numbered,
  patch: Issues.Patch,
  now: number,
): Promise<Issues.Val> {
  if (patch.title !== undefined || patch.body !== undefined)
    return notOfAFile(f, "change its title or text by committing to it");
  if (patch.milestone !== undefined && patch.milestone !== null)
    return notOfAFile(f, "a file has no milestone");
  const { labels, assignees } = patch;
  return change(
    access,
    f,
    {
      state: patch.state,
      labels: labels === undefined ? undefined : () => labels,
      assignees:
        assignees === undefined
          ? undefined
          : { accounts: assignees, how: "set" },
    },
    now,
  );
}

const sameLabel = (a: string, b: string): boolean =>
  a.toLowerCase() === b.toLowerCase();

/** The labels routes: `names` added to the file's, or taken off it (404 when one isn't on it). */
function label(
  access: Repo.ContextAccess,
  f: Numbered,
  names: readonly string[],
  how: "add" | "remove",
  now: number,
): Promise<Issues.Val> {
  return change(
    access,
    f,
    {
      labels: (was) => {
        if (how === "add")
          return [
            ...was,
            ...names.filter((n) => !was.some((w) => sameLabel(w, n))),
          ];
        const left = was.filter((w) => !names.some((n) => sameLabel(w, n)));
        return left.length === was.length ? gone("label") : left;
      },
    },
    now,
  );
}

// ---- comments by id ----

/** Whether `id` is one a comment file was given. */
const isFileComment = (id: number): boolean => id > Record_.COMMENT_ID_BASE;

const commentRow = (sql: SqlStorage, id: number): RecordSql.ListedRow =>
  RecordSql.selectCommentById(sql, id) ?? gone("comment");

async function readComment(
  access: Repo.ContextAccess,
  id: number,
): Promise<Issues.CommentVal> {
  await can(access, "contents:read");
  const { context } = access;
  return commentAt(context, commentRow(context.sql, id).path);
}

/** `POST /issues/:n/promote`: POST /record/promote against the file's blob as indexed. */
async function promote(
  access: Repo.ContextAccess,
  f: Numbered,
  promotion: Issues.Promotion,
  now: number,
): Promise<Issues.Promoted> {
  const answer = await writer(access);
  const row = RecordSql.selectFileRow(
    access.context.sql,
    "record_files",
    f.path,
  );
  if (row === undefined || row.oid === null)
    return gone("issue " + String(f.number));
  const item = promotion.item.trim();
  const title = (promotion.title ?? item).trim();
  for (const [name, value, max] of [
    ["item", item, Issues.MAX_ITEM],
    ["title", title, 256],
  ] as const)
    if (value === "" || value.length > max)
      throw new HttpError({
        status: 422,
        type: "validation",
        message: `${name} is 1 to ${String(max)} characters`,
      });
  return RecordWrites.promote(
    access,
    answer,
    { path: f.path, base: row.oid, item, title, body: promotion.body ?? "" },
    now,
  );
}

async function editComment(
  access: Repo.ContextAccess,
  id: number,
  body: string,
  now: number,
): Promise<Issues.CommentVal> {
  const answer = await writer(access);
  const { path, oid } = commentRow(access.context.sql, id);
  if (oid === null) return gone("comment");
  await RecordWrites.editIssue(access, answer, { path, base: oid, body }, now);
  return commentAt(access.context, path);
}

async function deleteComment(
  access: Repo.ContextAccess,
  id: number,
  now: number,
): Promise<void> {
  const answer = await writer(access);
  const { path, oid } = commentRow(access.context.sql, id);
  if (oid === null) return gone("comment");
  await RecordWrites.deleteComment(access, answer, path, oid, now);
}

// ---- lists ----

/** The list's filters in the names front matter holds; null when no file can match them. */
async function filterOf(
  context: Repo.Context,
  q: Issues.Query,
  limit: number,
): Promise<RecordSql.NumberedFilter | null> {
  if (q.milestone !== undefined && q.milestone !== "none") return null;
  const { assignee, mentioned } = q;
  const ids = [assignee, mentioned].filter((x) => typeof x === "number");
  const logins =
    ids.length === 0
      ? new Map<number, string>()
      : await context.ports.directory.logins(ids);
  let who: string | null = null;
  if (assignee === "any") who = "*";
  else if (assignee === "none") who = "none";
  else if (assignee !== undefined) {
    who = logins.get(assignee) ?? null;
    if (who === null) return null;
  }
  const named = mentioned === undefined ? null : logins.get(mentioned);
  if (named === undefined) return null;
  return {
    state: q.state ?? "open",
    labels: q.labels ?? [],
    assignee: who,
    author: q.author ?? null,
    mentioned: named,
    since: q.since ?? null,
    sort: q.sort ?? "created",
    descending: (q.direction ?? "desc") === "desc",
    after:
      q.cursor === undefined
        ? null
        : (IssuesSql.decodeCursor(q.cursor) ?? null),
    limit,
  };
}

/**
 * The place of the last of the `skip` items a numbered page passes over in the merged list, or the
 * list's last when it's shorter; null when it's empty. Two reads of at most `skip` places each.
 */
function placeAfter(
  sql: SqlStorage,
  by: readonly RecordSql.ClosedBy[],
  q: Issues.Query,
  filter: RecordSql.NumberedFilter,
  skip: number,
): { readonly key: number; readonly number: number } | null {
  const sign = filter.descending ? -1 : 1;
  const places = [
    ...IssuesSql.listPlaces(sql, q, skip),
    ...RecordSql.selectNumberedPlaces(sql, by, { ...filter, limit: skip }),
  ].sort(
    (a, b) => sign * (a.key === b.key ? a.number - b.number : a.key - b.key),
  );
  return places[Math.min(skip, places.length) - 1] ?? null;
}

/**
 * `GET /issues?files=true`: the issues and the numbered issue files as one list, one order and one
 * cursor (both number from one sequence). Only for a caller who may read the repository's contents;
 * another's list is the issues alone. ≤ 4 subrequests past the list's own can().
 */
async function list(
  access: Repo.ContextAccess,
  asked: Issues.Query,
  limit: number,
  skip = 0,
): Promise<Issues.List<Issues.Val>> {
  const { context } = access;
  const { sql, entity } = context;
  const reads =
    (await ifAllowed(allows(access, "contents:read").then(() => true))) ===
    true;
  const first = reads ? await filterOf(context, asked, limit + 1) : null;
  // Read together, with no await between, so one page is one moment of both.
  if (first === null)
    return IssuesSql.list(sql, entity.repoId, asked, limit, skip);
  const by = closedBy(sql, RecordSql.selectIssueProjects(sql));
  const after = skip === 0 ? null : placeAfter(sql, by, asked, first, skip);
  const q =
    after === null
      ? asked
      : { ...asked, cursor: IssuesSql.encodeCursor(after) };
  const filter = after === null ? first : { ...first, after };
  const issues = IssuesSql.list(sql, entity.repoId, q, limit);
  const files = RecordSql.selectNumberedPage(sql, by, filter);
  const keyOf = (i: Issues.Val): number =>
    filter.sort === "created"
      ? i.number
      : filter.sort === "updated"
        ? i.updatedAt
        : i.comments;
  const sign = filter.descending ? -1 : 1;
  const all = [...issues.items, ...(await issuesOf(context, files.rows))].sort(
    (a, b) => {
      const [x, y] = [keyOf(a), keyOf(b)];
      return sign * (x === y ? a.number - b.number : x - y);
    },
  );
  const items = all.slice(0, limit);
  const last = items.at(-1);
  return {
    items,
    next:
      last !== undefined && (all.length > limit || issues.next !== null)
        ? IssuesSql.encodeCursor({ key: keyOf(last), number: last.number })
        : null,
    counts: {
      open: issues.counts.open + files.counts.open,
      closed: issues.counts.closed + files.counts.closed,
    },
  };
}

export {
  fileAt,
  notOfAFile,
  isFileComment,
  read,
  page,
  comments,
  timeline,
  comment,
  edit,
  label,
  change,
  promote,
  readComment,
  editComment,
  deleteComment,
  list,
};
