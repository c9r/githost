// Issue files by number (docs/api/issues.md, "Numbers for issue files"). A file takes its number
// from the repository's one sequence, and people and agents are shown it, so it works wherever an
// issue's number does: the issues routes answer here when their number (or comment id) is a file's,
// with the same values (Issues.Val, Issues.CommentVal) and `file` naming the file. Every front
// reads those routes, so none needs a second way to ask.
//
// What differs is the file's nature. Reading one is reading the repository (contents:read), and
// writing is a commit by the caller (contents:write, record-writes.ts), or by githost for a caller
// with a role here who can't push (writerOf). A file has no lock,
// reactions, milestone or edit history of ours, and its title and text change by a commit: those
// are refused (422) and say where the file is.
//
// Subrequests: can() ≤ 2; a read then names the people in front matter (≤ 2, record-people.ts) and a
// list its filters' logins (1). A write is one record write (record-routes.ts), read back.
import type { SqlStorage } from "@cloudflare/workers-types";
import { JOB_ID } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as ProvenanceSql from "../provenance/provenance-sql.ts";
import * as IssuesOps from "../issues/issues-ops.ts";
import * as IssuesReach from "../issues/issues-reach.ts";
import * as IssuesSimilar from "../issues/issues-similar.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import * as Issues from "../issues/issues.ts";
import { rank } from "../repo/actions.ts";
import { allows, can, type Answer as CanAnswer } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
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
    const { state } = RecordOps.issueKeysOf(sql, project, folder);
    // JSON paths have no escape for a quote: no schema's key holds one that a file could match.
    const key = state.key.replaceAll('"', "");
    return { project, key, path: `$."${key}"`, closed: state.closed };
  });
}

function projectOf(sql: SqlStorage, path: string): string {
  return (
    RecordSql.selectFileRow(sql, "record_files", path)?.project ?? gone("issue")
  );
}

/** Issue file `path` as a numbered row; undefined when it isn't one (any more). */
function numberedRow(
  sql: SqlStorage,
  path: string,
): RecordSql.NumberedRow | undefined {
  const project = RecordSql.selectFileRow(sql, "record_files", path)?.project;
  const [by] = project === undefined ? [] : closedBy(sql, [project]);
  return by === undefined ? undefined : RecordSql.selectNumbered(sql, by, path);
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

/** Whom a file's row credits (its pusher, record-credit.ts), as the issue's actor; nobody when none. */
const actorOf = (who: Record_.Who | null): Repo.Actor => ({
  accountId: who?.accountId ?? Issues.NOBODY,
  ownerId: who?.accountId == null ? null : (who.ownerId ?? null),
});

/** The file's facts about who it's credited to: the name, and the author line where it's only a claim. */
const creditOf = (
  who: Record_.Who | null,
): Pick<Issues.File, "author" | "claimed"> => ({
  author: who?.name ?? null,
  ...(who?.claimed === undefined ? {} : { claimed: who.claimed.name }),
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
    const front = RecordSql.frontOf(r.front);
    return { r, front, assignees: RecordOps.assigneesOf(front) };
  });
  const people = await RecordPeople.people(
    context,
    [],
    read.flatMap((x) => x.assignees),
  );
  // Who closed each closed one, and when: the last change its history has that set its state to
  // its schema's closed value (an issue file has no close of its own to read).
  const folder = RecordOps.issuesFolderOf(sql);
  const keys = new Map<string, Record_.IssueKeys>();
  const keysOf = (project: string) => {
    const k = keys.get(project) ?? RecordOps.issueKeysOf(sql, project, folder);
    keys.set(project, k);
    return k;
  };
  // Its board column: its front matter's state, as written (a list's first).
  const columnOf = (front: Record_.Front, project: string) => {
    const v = front[keysOf(project).state.key];
    const first: unknown = Array.isArray(v) ? v[0] : v;
    return typeof first === "string" && first !== "" ? first : null;
  };
  const closing = (path: string, project: string) => {
    const k = keysOf(project);
    const to = k.state.closed;
    return (
      RecordSql.selectHistory(sql, path)
        .reverse()
        .find((e) => {
          const v = e.changed[k.state.key]?.new;
          const first: unknown = Array.isArray(v) ? v[0] : v;
          return (
            typeof first === "string" &&
            (first === to || first.toLowerCase() === "closed")
          );
        }) ?? null
    );
  };
  return read.map(({ r, front, assignees }) => {
    const author = whoOf(r.added_by);
    const closed = r.is_closed !== 0;
    // Before a pass reads the close into its history (a close githost noted just now), its last
    // change is the close.
    const shut = !closed
      ? null
      : (closing(r.path, r.project) ??
        (r.changed_at === null
          ? null
          : { at: r.changed_at, author: whoOf(r.changed_by) }));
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
      closedAt: shut?.at ?? null,
      closedBy: shut === null ? null : actorOf(shut.author),
      mergedAt: null,
      // An issue file's parent and children are its front matter's, until the import brings them in as sub-issues.
      parent: null,
      parentElsewhere: null,
      subIssues: { total: 0, completed: 0 },
      dependencies: Issues.NO_DEPENDENCIES,
      type: null,
      version: r.oid ?? "0",
      file: {
        path: r.path,
        branch: r.branch,
        ...creditOf(author),
        assignees,
        column: columnOf(front, r.project),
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

/** Issue file `number` (≤ 2); undefined when no file holds it, or its file is gone. */
async function issueNumbered(
  context: Repo.Context,
  number: number,
): Promise<Issues.Val | undefined> {
  const f = fileAt(context.sql, number);
  return f === undefined ||
    RecordSql.selectFileRow(context.sql, "record_files", f.path) === undefined
    ? undefined
    : issueAt(context, f.path);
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
      ...creditOf(author),
      assignees: [],
      column: null,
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

/** can() for a write; the branch it's to is judged as it's made (RecordWrites.writerOf). */
const writer = (access: Repo.ContextAccess): Promise<CanAnswer> =>
  can(access, "contents:write");

/** Paths githost may write for someone who can't push: Markdown inside an issue folder, nothing else. */
const issueFilesOnly = (folder: string): CanAnswer["paths"] => ({
  limited: false,
  scopes: [],
  check: (changed) =>
    changed.every(
      (p) => p.endsWith(".md") && ("/" + p).includes("/" + folder + "/"),
    )
      ? { ok: true }
      : {
          ok: false,
          status: 403,
          reason: "only issue files are written this way",
          path: null,
          source: "githost",
        },
});

type Asks = "speak" | "state" | "triage" | "own";

/**
 * Who a write to the issue file at `path` is for. One who may push it commits it themselves. Anyone
 * else with a role somebody gave them here, and issues: write on what they came with, has githost
 * commit it (a CI job too, on its token's `issues: write`, as github-actions[bot]), protected branch or not: keeping issues as files is the owner's consent to that folder
 * changing so. They may do what they could on a numbered issue: `speak`; close or reopen (`state`)
 * their own, or any with triage; label and assign with `triage`. A comment they change is their
 * `own`, always. Someone who only reads a public repository is refused. All of it is judged on the
 * branch the write goes to (`to`, for a file that isn't there yet), and a locked branch takes
 * nothing from anyone. ≤ 2 subrequests.
 */
async function writerOf(
  access: Repo.ContextAccess,
  path: string,
  asks: Asks,
  to: RecordWrites.Target = { path },
  /** can()'s answer for issues:write, from a caller that has asked: one subrequest fewer. */
  asked?: CanAnswer,
): Promise<RecordWrites.Writer> {
  const { context } = access;
  const direct = await pusherOf(access, path, to);
  if (direct !== null) return direct;
  const folder = RecordOps.issuesFolderOf(context.sql);
  const answer = await behalfOf(
    access,
    asks === "triage" ? "issues:triage" : "issues:write",
    folder === null ? null : issueFilesOnly(folder),
    to,
    asked,
  );
  const theirs = (): boolean => isTheirs(context.sql, path, answer);
  if (asks === "own" && !theirs())
    return forbidden("only its author, or someone who can write here");
  if (asks === "state" && rank(answer.role) < rank("triage") && !theirs())
    return forbidden("only its author, or someone with triage access");
  return answer;
}

/** The caller, when they may push `path` themselves to the branch `to` is on; else null. 1 subrequest. */
async function pusherOf(
  access: Repo.ContextAccess,
  path: string,
  to: RecordWrites.Target,
): Promise<RecordWrites.Writer | null> {
  const direct = await ifAllowed(
    writer(access).then((a) => RecordWrites.writerOf(access.context, a, to)),
  );
  return direct?.paths.check([path], true).ok === true ? direct : null;
}

/**
 * The caller as one githost commits for: someone with a role here and `action`, where `to`'s branch
 * isn't locked, at `paths` alone (null: this repository keeps none here). 1 subrequest.
 */
async function behalfOf(
  access: Repo.ContextAccess,
  action: "issues:triage" | "issues:write",
  paths: CanAnswer["paths"] | null,
  to: RecordWrites.Target,
  /** can()'s answer for `action`, from a caller that has asked. */
  asked?: CanAnswer,
): Promise<RecordWrites.Writer> {
  const answer = asked ?? (await can(access, action));
  const { accountId, kind } = answer.subject;
  if (!answer.inside || (accountId === null && kind !== "job"))
    return forbidden(
      "this issue is a file, and changing it takes a role in the repository",
    );
  // Consent to githost's files is the owner's, never a role's: a file on the default branch of a
  // mirror, or of a repository shared with GitHub, splits the two. So say what to do instead.
  if (paths === null)
    return forbidden(
      "This repository doesn't keep issues as files yet. Open a numbered issue, or ask an admin to let githost keep issues here.",
    );
  return RecordWrites.writerOf(
    access.context,
    { ...answer, paths: narrowed(answer.paths, paths), behalf: true },
    to,
  );
}

/**
 * What githost may write for someone, inside what they may write themselves: a write passes the
 * caller's own limits (a grant's, a token's or a role's paths) first, refused as they'd refuse it,
 * then githost's. Committing for someone never reaches past their own limits.
 */
const narrowed = (
  own: CanAnswer["paths"],
  githost: CanAnswer["paths"],
): CanAnswer["paths"] => ({
  limited: own.limited,
  scopes: own.scopes,
  check: (changed, complete) => {
    const theirs = own.limited
      ? own.check(changed, complete)
      : { ok: true as const };
    return theirs.ok ? githost.check(changed, complete) : theirs;
  },
});

/**
 * Whether the caller is who githost saw add the file at `path`; a commit's author line isn't asked. What
 * one CI job of this repository added is any job's of it, as its numbered comments are (acting.ts).
 */
function isTheirs(sql: SqlStorage, path: string, answer: CanAnswer): boolean {
  const sha = RecordSql.selectFileRow(sql, "record_files", path)?.added_sha;
  if (sha === undefined || sha === null) return false;
  const by = ProvenanceSql.selectCommitPushes(sql, [sha]).get(sha)?.agentId;
  const me = answer.subject.kind === "job" ? JOB_ID : answer.subject.accountId;
  return by !== undefined && by !== null && by === me;
}

/** A file beside issue `path`, where its comments go: what path grants are asked about. */
const besideOf = (path: string): string => path.replace(/\.md$/, "/x.md");

/** Who a comment on the issue file at `issue` is for: it goes where the issue is. */
const speakerOf = (
  access: Repo.ContextAccess,
  issue: string,
): Promise<RecordWrites.Writer> =>
  writerOf(access, besideOf(issue), "speak", { path: issue });

function forbidden(message: string): never {
  throw new HttpError({ status: 403, type: "forbidden", message });
}

/** What can() answers, or null when it refuses; anything else it throws is a failure. */
async function ifAllowed<T>(
  asked: Promise<T>,
  /** Given the refusal's words, when it's refused. */
  why: (message: string) => void = () => {},
): Promise<T | null> {
  try {
    return await asked;
  } catch (error) {
    if (error instanceof HttpError && error.status < 500) {
      why(error.message);
      return null;
    }
    throw error;
  }
}

/**
 * Who an edit of a file's front matter or text is for (PATCH /record/file). An issue's own text, and
 * how its board orders it, stay a push's to change.
 */
function editorOf(
  access: Repo.ContextAccess,
  edit: Record_.IssueEdit,
): Promise<RecordWrites.Asked> {
  const row = RecordSql.selectFileRow(
    access.context.sql,
    "record_files",
    edit.path,
  );
  if (row?.kind === "comment") return writerOf(access, edit.path, "own");
  if (row?.kind !== "issue" || edit.body !== undefined) return writer(access);
  return writerOf(
    access,
    edit.path,
    edit.labels === undefined && edit.assignees === undefined
      ? "state"
      : "triage",
  );
}

/** What the caller may do on the page of the file at `path`, as its writes judge. ≤ 3 subrequests. */
async function viewerOf(
  access: Repo.ContextAccess,
  reader: CanAnswer,
  path: string,
): Promise<Issues.Viewer> {
  const { accountId } = reader.subject;
  // Asked once, as the least: what a role adds is read from the answer, as writerOf reads it.
  const may =
    accountId === null ? null : await ifAllowed(speakerOf(access, path));
  // A file whose branch is gone has no page to act on until the next pass: nothing is offered.
  const branch = RecordSql.selectFileRow(
    access.context.sql,
    "record_files",
    path,
  )?.branch;
  const locked = RecordWrites.isLocked(
    access.context,
    branch ?? access.context.entity.defaultBranch,
  );
  const no = (reason: string, hint: string): Issues.Allowance =>
    accountId === null
      ? refused("You're not signed in.", "Sign in to take part.")
      : locked
        ? refused(
            "This issue is a file, and the branch it's on is locked.",
            "A maintainer can unlock it in its protection rule.",
          )
        : refused(reason, hint);
  const triage =
    may !== null && rank(may.role) >= rank("triage")
      ? ALLOWED
      : no(
          "This needs triage access to the repository.",
          "Ask a maintainer for triage access.",
        );
  return {
    account: accountId,
    role: reader.role,
    can: {
      comment:
        may === null
          ? no(
              "This issue is a file: commenting takes a role in the repository.",
              "Ask a maintainer for access.",
            )
          : ALLOWED,
      close:
        triage.allowed ||
        (may !== null && isTheirs(access.context.sql, path, may))
          ? ALLOWED
          : no(
              "Only the author or someone with triage access can do this.",
              "Ask a maintainer for triage access.",
            ),
      triage,
      edit: refused("This issue is a file: edit it in the repository."),
      lock: refused("This issue is a file, which can't be locked."),
      react: refused("This issue is a file, which takes no reactions."),
    },
    reactions: [],
    // An issue file has no subscriptions yet (docs/using/notifications.md#subscriptions).
    subscription: null,
  };
}

// ---- the issues routes, for a file ----

/**
 * `POST /issues` in a repository that keeps its issues as files: a file, whichever way it's opened,
 * so whoever works here next finds it, and what's said on it, where they look. One who can't commit
 * to the default branch has githost commit it (writerOf). Where it isn't a file, why: the repository
 * keeps none, or it couldn't be committed for the caller (no role here, a branch that takes nothing),
 * with the refusal's words: a stranger's issue is a numbered one, as it always was.
 */
async function open(
  access: Repo.ContextAccess,
  asked: CanAnswer,
  create: Issues.Create,
  now: number,
): Promise<
  | Issues.Val
  | { readonly kept: "no-files" | "refused"; readonly refused: string | null }
> {
  const { context } = access;
  if (!RecordOps.keepsIssueFiles(context.sql))
    return { kept: "no-files", refused: null };
  const { title, body } = IssuesOps.checkOpen(context, create);
  const project = create.project ?? "";
  const folder = RecordOps.issuesFolderOf(context.sql) ?? "";
  let refused = "";
  const answer = await ifAllowed(
    writerOf(
      access,
      (project === "" ? "" : project + "/") + folder + "/x.md",
      "speak",
      { project },
      asked,
    ),
    (message) => (refused = message),
  );
  if (answer === null) return { kept: "refused", refused };
  if (create.milestone !== undefined && create.milestone !== null)
    throw new HttpError({
      status: 422,
      type: "validation",
      message:
        "this repository keeps its issues as files, which have no milestone",
    });
  // Dropped for one below triage, as on a numbered issue: in a file they're only lines of it.
  const triages = rank(answer.role) >= rank("triage");
  const ids = triages ? (create.assignees ?? []) : [];
  const logins =
    ids.length === 0
      ? new Map<number, string>()
      : await context.ports.directory.logins(ids);
  const { path } = await RecordWrites.openIssue(
    access,
    { ...answer, few: true },
    {
      project,
      // One line: it's the file's heading.
      title: title.replace(/\s+/g, " ").trim(),
      body,
      state: null,
      parent: null,
      assignees: ids.flatMap((id) => logins.get(id) ?? []),
      labels: triages ? [...new Set(create.labels ?? [])] : [],
    },
    now,
  );
  return issueAt(context, path);
}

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
  const viewer = await viewerOf(access, reader, f.path);
  const issue = await issueAt(context, f.path);
  return {
    issue,
    viewer,
    timeline: windowOf(context, f, params),
    labels: { items: [], total: 0 },
    milestones: { items: [], total: 0 },
    types: [],
    dependencies: { blockedBy: [], blocking: [] },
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

/**
 * `GET /issues/comments`: a page of the repository's live comments, numbered issues' and then issue
 * files', each in its id's order, so one cursor (the last id) walks both: comment files' ids all lie
 * above Record_.COMMENT_ID_BASE. Files' comments are only for a caller who may read the contents, as
 * the issue list's files are. `since` keeps those changed at or after it; `skip` passes over the
 * first that many of both. No subrequest past the two permission checks.
 */
async function repoComments(
  access: Repo.ContextAccess,
  q: {
    readonly after: number;
    readonly since: number;
    readonly limit: number;
    readonly skip: number;
  },
): Promise<Repo.Page<Issues.CommentVal>> {
  await allows(access, "issues:read");
  const { sql, entity } = access.context;
  const numbered =
    q.after >= Record_.COMMENT_ID_BASE
      ? { items: [], next: null }
      : IssuesSql.selectRepoComments(
          sql,
          entity.repoId,
          q.after,
          q.limit,
          q.skip,
          q.since,
        );
  const room = q.limit - numbered.items.length;
  // A full page of them still asks the files for one, to know whether a next page starts there.
  if (numbered.next !== null) return numbered;
  const reads =
    (await ifAllowed(allows(access, "contents:read").then(() => true))) ===
    true;
  if (!reads) return numbered;
  // What the skip didn't spend on numbered comments: none left when it reached one of them.
  const skip =
    q.skip === 0 || numbered.items.length > 0
      ? 0
      : Math.max(
          0,
          q.skip -
            (q.after >= Record_.COMMENT_ID_BASE
              ? 0
              : IssuesSql.countRepoComments(sql, q.after, q.since)),
        );
  const files = RecordSql.selectCommentsById(
    sql,
    Math.max(q.after, Record_.COMMENT_ID_BASE),
    q.since,
    room + 1,
    skip,
  );
  const items = [
    ...numbered.items,
    ...files
      .slice(0, room)
      .map((row) => commentOf(entity.repoId, row.issue_number, row)),
  ];
  return {
    items,
    next:
      files.length > room ? String(items.at(-1)?.commentId ?? q.after) : null,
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
  },
  now: number,
): Promise<Issues.CommentVal> {
  const answer = await speakerOf(access, f.path);
  const { path } = await RecordWrites.comment(
    access,
    { ...answer, few: true },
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

/** The comment file of id `id`; undefined when none has it, or it's gone. */
function commentNumbered(
  context: Repo.Context,
  id: number,
): Issues.CommentVal | undefined {
  const row = RecordSql.selectCommentById(context.sql, id);
  return row === undefined || row.issue === null
    ? undefined
    : commentAt(context, row.path);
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
 * Changes in flight, by repository and file: the newest one's settling. In memory, as the design keeps
 * what needs no row (rule 3); losing it on eviction loses nothing, since the object's requests go
 * with it.
 */
const changing = new Map<string, Promise<unknown>>();

/**
 * The file's front matter changed in one commit, and the issue as it reads after. Changes to one file
 * here run one after another: each is relative to the file as it stands (a label added, an assignee
 * removed, a state), so when two arrive together (gh sends a label's and an assignee's mutations at
 * once) the second reads what the first wrote, instead of being refused as changed since it was
 * read. The caller never read the file; the issue is what they named. No subrequest is spent again.
 */
async function change(
  access: Repo.ContextAccess,
  f: Numbered,
  c: Change,
  now: number,
): Promise<Issues.Val> {
  const key = `${String(access.context.entity.repoId)} ${f.path}`;
  const before = changing.get(key) ?? Promise.resolve();
  const run = before.then(
    () => changeOnce(access, f, c, now),
    () => changeOnce(access, f, c, now),
  );
  const settled = run.then(
    () => undefined,
    () => undefined,
  );
  changing.set(key, settled);
  try {
    return await run;
  } finally {
    if (changing.get(key) === settled) changing.delete(key);
  }
}

/**
 * `change`, alone on its file: read the file's row, and commit against the blob read. A state that's
 * already so is left as written: a file in progress is open, and opening it doesn't move it back.
 */
async function changeOnce(
  access: Repo.ContextAccess,
  f: Numbered,
  c: Change,
  now: number,
): Promise<Issues.Val> {
  const answer = await writerOf(
    access,
    f.path,
    c.labels === undefined && c.assignees === undefined ? "state" : "triage",
  );
  const { context } = access;
  const { sql, ports } = context;
  const row = rowAt(sql, f.path);
  if (row.oid === null) return gone("issue");
  const front = RecordSql.frontOf(row.front);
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
      { ...answer, few: true },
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
  const made = await RecordWrites.promote(
    access,
    { ...answer, few: true },
    { path: f.path, base: row.oid, item, title, body: promotion.body ?? "" },
    now,
  );
  return { ...made, parentRefused: null };
}

async function editComment(
  access: Repo.ContextAccess,
  id: number,
  body: string,
  now: number,
): Promise<Issues.CommentVal> {
  const { path, oid } = commentRow(access.context.sql, id);
  const answer = await writerOf(access, path, "own");
  if (oid === null) return gone("comment");
  await RecordWrites.editIssue(
    access,
    { ...answer, few: true },
    { path, base: oid, body },
    now,
  );
  return commentAt(access.context, path);
}

async function deleteComment(
  access: Repo.ContextAccess,
  id: number,
  now: number,
): Promise<void> {
  const { path, oid } = commentRow(access.context.sql, id);
  const answer = await writerOf(access, path, "own");
  if (oid === null) return gone("comment");
  await RecordWrites.deleteComment(
    access,
    { ...answer, few: true },
    path,
    oid,
    now,
  );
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

/**
 * `GET /issues/similar`: the open issues, pull requests and numbered issue files most like `title` but
 * `except`, from the newest SIMILAR_READ, a file's number being among the repository's newest
 * SIMILAR_AMONG. The files only for a caller who may read the
 * repository's contents: neither they nor how common their words are show in another's answer.
 * No subrequests past can()'s.
 */
async function similar(
  access: Repo.ContextAccess,
  title: string,
  except: number | undefined,
): Promise<Issues.Similar> {
  const { sql } = access.context;
  const reads =
    (await ifAllowed(allows(access, "contents:read").then(() => true))) ===
    true;
  const numbered = reads
    ? RecordSql.selectNewestFiles(sql, Issues.SIMILAR_AMONG)
    : [];
  const by = new Map(
    closedBy(sql, [...new Set(numbered.map((f) => f.project))]).map((b) => [
      b.project,
      b,
    ]),
  );
  const files = numbered.flatMap(({ number, title: named, project, front }) => {
    const b = by.get(project);
    return b === undefined || RecordSql.isClosed(front, b)
      ? []
      : [{ number, title: named, isPull: false }];
  });
  const newest = [
    ...IssuesSql.selectOpenTitles(sql, Issues.SIMILAR_READ),
    ...files,
  ]
    .sort((a, b) => b.number - a.number)
    .slice(0, Issues.SIMILAR_READ)
    .filter((i) => i.number !== except);
  return { items: IssuesSimilar.closest(title, newest, Issues.SIMILAR_MAX) };
}

export {
  numberedRow,
  issuesOf,
  writerOf,
  editorOf,
  speakerOf,
  open,
  issueNumbered,
  commentNumbered,
  fileAt,
  notOfAFile,
  isFileComment,
  read,
  page,
  comments,
  repoComments,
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
  similar,
};
