// The conversations read layer, inside the Repo DO: DO SQL only, a fixed number of queries per call.
// File subjects come from the record index (repo/record.ts readConversation, the one function that
// knows where a shape C comment lives); database subjects from issues/store.ts.
import type { SqlStorage } from "@cloudflare/workers-types";
import * as record from "../repo/record";
import { choicesOf, reachField } from "../issues/reach";
import {
  getIssue,
  type IssueData,
  type IssueQuery,
  issueComments,
  issueFilter,
  issuesNumbered,
  listIssues,
} from "../issues/store";
import {
  type Children,
  type Conversation,
  type ParentRef,
  type Entry,
  type Event,
  PAGE,
  type Subject,
  type SubjectFilter,
  type SubjectId,
  type SubjectPage,
  type Who,
} from "./model";

const iso = (ms: number) => new Date(ms).toISOString();
/** A time that may be unknown (0: a file whose last change the index couldn't date). */
const whenKnown = (ms: number): string | null => (ms > 0 ? iso(ms) : null);

/** A rank as a number (lower first); null when absent or not a number. */
const rankOf = (v: string | null): number | null => {
  const n = v === null || v.trim() === "" ? Number.NaN : Number(v);
  return Number.isFinite(n) ? n : null;
};

/** A commit author as the index stores it (record.ts Who), with the pusher githost saw. */
function whoOf(author: string | null, pusher: string | null): Who | null {
  if (author === null) return null;
  const w = JSON.parse(author) as record.Who;
  return {
    login: w.login,
    name: w.name,
    kind: w.kind === "unknown" ? null : w.kind,
    pushed_by:
      pusher === null || pusher.toLowerCase() === w.login?.toLowerCase()
        ? null
        : pusher,
  };
}

const dbWho = (login: string, kind: string): Who => ({
  login,
  name: login,
  kind: kind === "user" ? "user" : "agent",
  pushed_by: null,
});

const first = (v: string | string[] | undefined): string | null =>
  v === undefined ? null : typeof v === "string" ? v : (v[0] ?? null);
const list = (v: string | string[] | undefined): string[] =>
  v === undefined ? [] : typeof v === "string" ? [v] : v;

/** One conversation page, or null when the subject isn't there (a pull request isn't an issue here). */
export function readConversation(
  sql: SqlStorage,
  id: SubjectId,
  cursor: string,
): Conversation | null {
  return id.kind === "file"
    ? fileConversation(sql, id.path, cursor)
    : issueConversation(sql, id.number, cursor);
}

/** An index entry as a conversation's, with its author's kind (`asked_author`'s). */
function fileEntry(e: record.Entry, kind: string | null): Entry {
  return {
    id: e.path,
    author:
      e.author === null
        ? null
        : {
            login: e.author.login,
            name: e.author.name,
            kind: kind === "user" || kind === "agent" ? kind : null,
            pushed_by: e.author.pushed_by,
          },
    at: e.author?.at ?? null,
    markdown: e.markdown,
    truncated: e.truncated,
    edited: e.edited,
    ...(e.reach !== undefined ? { reach: e.reach } : {}),
  };
}

/**
 * The comment file a REST id names (record.ts fileCommentById), as a conversation entry with its
 * issue file's path and number; null when the id names no comment the index holds. One read.
 */
export function fileComment(
  sql: SqlStorage,
  id: number,
): { issue: string; number: number | null; entry: Entry } | null {
  const c = record.fileCommentById(sql, id);
  return c === null
    ? null
    : { issue: c.issue, number: c.number, entry: fileEntry(c.entry, c.kind) };
}

function fileConversation(
  sql: SqlStorage,
  path: string,
  cursor: string,
): Conversation | null {
  const c = record.readConversation(sql, path, cursor);
  if (c === null) return null;
  const keys = record.issueKeys(sql, c.project);
  // What the index's read leaves out: each row's author kind. One read.
  const paths = [c.path, ...c.comments.map((e) => e.path)];
  const rows = new Map(
    sql
      .exec<{ path: string; kind: string | null }>(
        `SELECT path, json_extract(asked_author, '$.kind') AS kind
         FROM record_issues WHERE path IN (SELECT value FROM json_each(?))`,
        JSON.stringify(paths),
      )
      .toArray()
      .map((r) => [r.path, r]),
  );
  const entry = (e: record.Entry): Entry =>
    fileEntry(e, rows.get(e.path)?.kind ?? null);
  const opening = entry(c.opening);
  const comments = c.comments.map(entry);
  const column = first(c.front[keys.column]);
  const lastAt = sql
    .exec<{ at: number | null }>(
      "SELECT MAX(COALESCE(asked_at, at)) AS at FROM record_issues WHERE kind = 'comment' AND issue = ?",
      c.path,
    )
    .one().at;
  const assignees = list(c.front["assignees"]).map((a) => a.replace(/^@/, ""));
  const due = record.dueOf(c.front[keys.due]);
  const open = !(column !== null && column === keys.closed);
  const byRow = sql
    .exec<{ assigned_by: string | null }>(
      "SELECT assigned_by FROM record_issues WHERE path = ? AND kind = 'issue'",
      c.path,
    )
    .toArray()[0]?.assigned_by;
  const by =
    byRow === null || byRow === undefined
      ? {}
      : (JSON.parse(byRow) as Record<string, string | null>);
  return {
    subject: {
      id: `file:${c.path}`,
      kind: "file",
      diverged: c.diverged,
      title: c.title,
      state: column !== null && column === keys.closed ? "closed" : "open",
      column,
      rank: rankOf(first(c.front[keys.order])),
      assignees,
      labels: list(c.front["labels"]),
      author: opening.author,
      created: opening.at,
      updated: whenKnown(
        Math.max(c.updated === null ? 0 : Date.parse(c.updated), lastAt ?? 0),
      ),
      comments: c.count,
      due,
      past_due: record.pastDue(due, open),
      path: c.path,
      project: c.project,
      branch: c.branch,
      number: record.fileNumber(sql, c.path),
      front: c.front,
    },
    entries: cursor === "" ? [opening, ...comments] : comments,
    parent: parentRef(sql, c.path),
    assigned_by: assignees.map((a) => ({
      assignee: a,
      by: by[a.toLowerCase()] ?? null,
    })),
    children: childrenOf(sql, c.path, keys, due),
    // The history is the file's whole recent past: on the first page, as the opening entry is.
    events: cursor === "" ? fileEvents(c.history, keys) : [],
    events_earlier: c.history.earlier,
    count: c.count,
    next: c.next,
    pending: c.pending,
  };
}

function issueConversation(
  sql: SqlStorage,
  n: number,
  cursor: string,
): Conversation | null {
  const d = getIssue(sql, n);
  if (d === undefined || d.pull === 1) return null;
  const page = cursor === "" ? 1 : Number(cursor);
  if (!Number.isInteger(page) || page < 1) return null;
  const { items, total } = issueComments(sql, n, undefined, page, PAGE);
  const author = dbWho(d.author, d.authorKind);
  const opening: Entry = {
    id: `issue:${n}`,
    author,
    at: iso(d.createdAt),
    markdown: d.body,
    truncated: false,
    edited: null,
  };
  const entries = items.map((cm): Entry => ({
    id: String(cm.id),
    author: dbWho(cm.author, cm.authorKind),
    at: iso(cm.at),
    markdown: cm.body,
    truncated: false,
    edited:
      cm.updatedAt !== null && cm.updatedAt > cm.at ? iso(cm.updatedAt) : null,
    ...reachField(choicesOf(cm.reach)),
  }));
  // This page's span of the timeline: from its first entry to the next page's first (≤ 4 × PAGE events).
  const from = page === 1 ? 0 : (items[0]?.at ?? Number.MAX_SAFE_INTEGER);
  const more = page * PAGE < total;
  const to = more ? (items.at(-1)?.at ?? 0) : Number.MAX_SAFE_INTEGER;
  // One past the page's events, to say they were cut (events_truncated).
  const eventRows = sql
    .exec<{
      event: string;
      actor: string;
      kind: string;
      at: number;
      data: string;
    }>(
      `SELECT event, actor, actor_kind AS kind, at, data FROM issue_events
       WHERE issue = ? AND at >= ? AND at < ? AND event IN ('closed', 'reopened', 'labeled', 'unlabeled', 'assigned', 'unassigned', 'renamed')
       ORDER BY id LIMIT ?`,
      n,
      from,
      to,
      PAGE * 4 + 1,
    )
    .toArray();
  const eventsCut = eventRows.length > PAGE * 4;
  const events = eventRows.slice(0, PAGE * 4).map((e): Event => {
    const data = JSON.parse(e.data) as {
      label?: { name?: string | undefined } | undefined;
      assignee?: { login?: string | undefined } | undefined;
    };
    return {
      kind: e.event,
      who: dbWho(e.actor, e.kind),
      at: iso(e.at),
      ...(data.label?.name !== undefined ? { label: data.label.name } : {}),
      ...(data.assignee?.login !== undefined
        ? { assignee: data.assignee.login }
        : {}),
    };
  });
  return {
    subject: {
      id: `issue:${n}`,
      kind: "issue",
      diverged: false,
      due: null,
      past_due: false,
      title: d.title,
      state: d.state,
      column: null,
      rank: null,
      assignees: d.assignees.map((a) => a.login),
      labels: d.labels.map((l) => l.name),
      author,
      created: iso(d.createdAt),
      updated: iso(d.updatedAt),
      comments: d.comments,
      path: null,
      project: null,
      branch: null,
      number: n,
      front: {},
    },
    entries: page === 1 ? [opening, ...entries] : entries,
    parent: null,
    assigned_by: d.assignees.map((a) => ({
      assignee: a.login,
      by:
        sql
          .exec<{ actor: string }>(
            `SELECT actor FROM issue_events WHERE issue = ? AND event = 'assigned'
               AND lower(json_extract(data, '$.assignee.login')) = ? ORDER BY id DESC LIMIT 1`,
            n,
            a.login.toLowerCase(),
          )
          .toArray()[0]?.actor ?? null,
    })),
    children: null,
    events,
    events_earlier: null,
    ...(eventsCut ? { events_truncated: true } : {}),
    count: total,
    next: more ? String(page + 1) : null,
    pending: false,
  };
}

type Row = {
  kind: "file" | "issue";
  path: string | null;
  number: number | null;
  project: string | null;
  branch: string | null;
  title: string;
  col: string | null;
  rnk: string | null;
  closed: number;
  assignees: string;
  labels: string;
  author: string | null;
  author_kind: string | null;
  pusher: string | null;
  created: number | null;
  updated: number;
  comments: number;
  /** File subjects: the due key's value as written (record.dueOf reads it); null otherwise. */
  due: string | null;
  /** File subjects: both the project's branch and the default branch changed it since they met. */
  diverged: number;
};

/** One part of a list over issue files and database issues: its rows, and its filter without the state. */
type Part = {
  select: string;
  from: string;
  /** Whether a row is closed, and what that expression binds. */
  closed: string;
  closedArgs: (string | null)[];
  /** What `from` binds before its WHERE (a join's parameters). */
  fromArgs: (string | number | null)[];
  args: (string | number | null)[];
};

/**
 * The issue files' part (listSubjects, listNumbered): every issue file under `project` (all without
 * one), read by one schema's keys, with its number when it has one. Logins and labels lowercased.
 */
function filePart(
  sql: SqlStorage,
  keys: NonNullable<ReturnType<typeof record.issueKeys>>,
  f: {
    project: string | undefined;
    assignee: string | undefined;
    labels: string[];
    author: string | undefined;
    mentioned: string | undefined;
  },
): Part {
  const who = f.assignee;
  const author = f.author;
  // Each file's own project's state key and closing value (record.ts issueKeys), as the board
  // reads them: a subproject whose schema closes with `shipped` is closed at `shipped`. Keys go
  // into JSON paths, so only record.ts's KEY-checked names are used; a project the map misses
  // reads by `keys`, the page's.
  const own = JSON.stringify(
    sql
      .exec<{ project: string }>(
        "SELECT DISTINCT project FROM record_issues WHERE kind = 'issue'",
      )
      .toArray()
      .flatMap(({ project }) => {
        const k = record.issueKeys(sql, project);
        return [{ p: project, k: k.column, c: k.closed }];
      }),
  );
  const key = `COALESCE(sk.k, '${keys.column}')`;
  // Without a closing value (a schema with no state enum) nothing is closed: x IS NULL is false.
  const closedOf = `(CASE WHEN sk.p IS NULL THEN ${keys.closed === null ? "NULL" : `'${keys.closed.replace(/'/g, "''")}'`} ELSE sk.c END)`;
  const col = `COALESCE(json_extract(i.front, '$."' || ${key} || '"[0]'), json_extract(i.front, '$."' || ${key} || '"'))`;
  const rnk = `COALESCE(json_extract(i.front, '$."${keys.order}"[0]'), json_extract(i.front, '$."${keys.order}"'))`;
  // The due key goes into a JSON path too: the default's name when it isn't a plain one.
  const dueKey = /^[A-Za-z0-9_-]{1,64}$/.test(keys.due) ? keys.due : "due";
  const lists = (k: string) =>
    `CASE json_type(i.front, '$.${k}') WHEN 'array' THEN json_extract(i.front, '$.${k}') WHEN 'text' THEN json_array(json_extract(i.front, '$.${k}')) ELSE '[]' END`;
  let where = "i.kind = 'issue'";
  const args: (string | number | null)[] = [];
  if (f.project !== undefined && f.project !== "") {
    where += " AND (i.project = ? OR (i.project > ? AND i.project < ?))";
    args.push(f.project, `${f.project}/`, `${f.project}0`);
  }
  if (who === "none")
    where += ` AND json_array_length(${lists("assignees")}) = 0`;
  else if (who === "*")
    where += ` AND json_array_length(${lists("assignees")}) > 0`;
  else if (who !== undefined) {
    where += ` AND EXISTS (SELECT 1 FROM json_each(${lists("assignees")}) a WHERE lower(ltrim(a.value, '@')) = ?)`;
    args.push(who);
  }
  for (const label of f.labels) {
    where += ` AND EXISTS (SELECT 1 FROM json_each(${lists("labels")}) l WHERE lower(l.value) = ?)`;
    args.push(label);
  }
  if (f.mentioned !== undefined) {
    where += " AND instr(lower(i.body), ?) > 0";
    args.push(`@${f.mentioned.toLowerCase()}`);
  }
  if (author !== undefined) {
    where += " AND lower(i.asked_author) = ?";
    args.push(author);
  }
  // Without a closing value (a schema with no state enum) nothing is closed: x IS NULL is false.
  return {
    select: `SELECT 'file' AS kind, i.path, fn.number AS number, i.project, i.branch, i.title, ${col} AS col, ${rnk} AS rnk,
       COALESCE(${col}, '') IS ${closedOf} AS closed, ${lists("assignees")} AS assignees, ${lists("labels")} AS labels,
       i.asked_author AS author, NULL AS author_kind, cp.agent AS pusher, i.asked_at AS created,
       MAX(i.at, COALESCE((SELECT MAX(COALESCE(c.asked_at, c.at)) FROM record_issues c WHERE c.kind = 'comment' AND c.issue = i.path), 0)) AS updated,
       (SELECT COUNT(*) FROM record_issues c WHERE c.kind = 'comment' AND c.issue = i.path) AS comments,
       CAST(COALESCE(json_extract(i.front, '$."${dueKey}"[0]'), json_extract(i.front, '$."${dueKey}"')) AS TEXT) AS due, i.diverged AS diverged`,
    from: `FROM record_issues i LEFT JOIN commit_pushes cp ON cp.oid = i.asked_sha LEFT JOIN file_numbers fn ON fn.path = i.path
       LEFT JOIN (SELECT json_extract(value, '$.p') AS p, json_extract(value, '$.k') AS k, json_extract(value, '$.c') AS c FROM json_each(?)) sk ON sk.p = i.project
       WHERE ${where}`,
    closed: `COALESCE(${col}, '') IS ${closedOf}`,
    closedArgs: [],
    fromArgs: [own],
    args,
  };
}

/**
 * Issue files and database issues together, as one SQL query over both: the Issues tab, For you,
 * and MCP `issues`. Newest activity first, or the board's order (file subjects only). One query.
 */
export function listSubjects(sql: SqlStorage, f: SubjectFilter): SubjectPage {
  // One schema for the page: the filtered project's (the root's when none). A subproject with a
  // schema of its own is listed by its parent's keys here; its board reads its own.
  const keys = record.issueKeys(sql, f.project ?? "");
  // Issue files have no milestone: a milestone filter leaves them out, except "none".
  const files =
    keys.folder !== null &&
    f.kind !== "issue" &&
    (f.milestone === undefined || f.milestone === "none");
  const issues =
    f.kind !== "file" &&
    f.sort !== "board" &&
    (f.project === undefined || f.project === "");
  const parts: Part[] = [];
  const who = f.assignee?.replace(/^@/, "").toLowerCase();
  const label = f.label?.toLowerCase();
  const author = f.author?.replace(/^@/, "").toLowerCase();
  if (files)
    parts.push(
      filePart(sql, keys, {
        project: f.project,
        assignee: who,
        labels: label === undefined ? [] : [label],
        author,
        mentioned: undefined,
      }),
    );
  if (issues) {
    let where = "n.pull = 0";
    const args: (string | number | null)[] = [];
    if (who === "none")
      where +=
        " AND NOT EXISTS (SELECT 1 FROM issue_assignees a WHERE a.issue = n.number)";
    else if (who === "*")
      where +=
        " AND EXISTS (SELECT 1 FROM issue_assignees a WHERE a.issue = n.number)";
    else if (who !== undefined) {
      where +=
        " AND EXISTS (SELECT 1 FROM issue_assignees a WHERE a.issue = n.number AND lower(a.login) = ?)";
      args.push(who);
    }
    if (label !== undefined) {
      where +=
        " AND EXISTS (SELECT 1 FROM issue_labels il JOIN labels l ON l.id = il.label WHERE il.issue = n.number AND l.name = ?)";
      args.push(label);
    }
    if (author !== undefined) {
      where += " AND lower(n.author) = ?";
      args.push(author);
    }
    if (f.milestone === "none") where += " AND n.milestone IS NULL";
    else if (f.milestone === "*") where += " AND n.milestone IS NOT NULL";
    else if (f.milestone !== undefined) {
      where += " AND n.milestone = ?";
      args.push(Number(f.milestone));
    }
    parts.push({
      select: `SELECT 'issue' AS kind, NULL AS path, n.number, NULL AS project, NULL AS branch, n.title, NULL AS col, NULL AS rnk,
         n.state = 'closed' AS closed,
         (SELECT json_group_array(login) FROM (SELECT login FROM issue_assignees WHERE issue = n.number ORDER BY login)) AS assignees,
         (SELECT json_group_array(name) FROM (SELECT l.name FROM issue_labels il JOIN labels l ON l.id = il.label WHERE il.issue = n.number ORDER BY l.name)) AS labels,
         n.author, n.author_kind, NULL AS pusher, n.created_at AS created, n.updated_at AS updated,
         (SELECT COUNT(*) FROM comments c WHERE c.review = n.number AND c.path IS NULL) AS comments,
         NULL AS due, 0 AS diverged`,
      from: `FROM issues n WHERE ${where}`,
      closed: "n.state = 'closed'",
      closedArgs: [],
      fromArgs: [],
      args,
    });
  }
  if (parts.length === 0)
    return {
      subjects: [],
      next: null,
      pending: false,
      counts: { open: 0, closed: 0 },
    };
  const state = (p: Part) =>
    f.state === "all"
      ? ""
      : f.state === "closed"
        ? ` AND ${p.closed}`
        : ` AND NOT (${p.closed})`;
  // Bound in the SQL's order: the select's `closed`, the WHERE, then the state filter.
  const bound = (p: Part) => [
    ...p.closedArgs,
    ...p.fromArgs,
    ...p.args,
    ...(f.state === "all" ? [] : p.closedArgs),
  ];
  const order =
    f.sort === "board"
      ? // The board's order: numeric ranks first, lower first; then the rest by path.
        `CASE WHEN rnk IS NOT NULL AND ${record.NUMERIC("rnk")} THEN CAST(rnk AS REAL) END IS NULL,
         CASE WHEN rnk IS NOT NULL AND ${record.NUMERIC("rnk")} THEN CAST(rnk AS REAL) END, path`
      : "updated DESC, kind, path, number DESC";
  const rows = sql
    .exec<Row>(
      `SELECT * FROM (${parts.map((p) => `${p.select} ${p.from}${state(p)}`).join(" UNION ALL ")}) ORDER BY ${order} LIMIT ? OFFSET ?`,
      ...parts.flatMap(bound),
      PAGE + 1,
      f.cursor,
    )
    .toArray();
  // Both states' counts under the same filter: the state tabs' numbers.
  const tally = sql
    .exec<{ closed: number; n: number }>(
      `SELECT closed, COUNT(*) AS n FROM (${parts.map((p) => `SELECT ${p.closed} AS closed ${p.from}`).join(" UNION ALL ")}) GROUP BY closed`,
      ...parts.flatMap((p) => [...p.closedArgs, ...p.fromArgs, ...p.args]),
    )
    .toArray();
  const more = rows.length > PAGE;
  return {
    subjects: rows.slice(0, PAGE).map(subjectOf),
    next: more ? String(f.cursor + PAGE) : null,
    pending: files
      ? record.issuesBuilding(sql) || record.recordStale(sql)
      : false,
    counts: {
      open: tally.find((t) => t.closed !== 1)?.n ?? 0,
      closed: tally.find((t) => t.closed === 1)?.n ?? 0,
    },
  };
}

/** A numbered issue file in GET /issues: its subject, and its opening's text. */
export type NumberedFile = {
  number: number;
  subject: Subject;
  markdown: string;
};
/** A GET /issues item: a database issue or pull request, or a numbered issue file. */
export type Listed =
  | { kind: "issue"; issue: IssueData }
  | ({ kind: "file" } & NumberedFile);

/**
 * GET /issues (issues/routes.ts): database issues and pull requests, and the numbered issue files
 * beside them (docs/api/record.md "Numbers for issue files"), as one page in one sort. Files have
 * no milestone, so a milestone filter other than `none`, or `pulls=true`, leaves them out; they're
 * read by the root's schema, as the Issues tab reads them. Four queries.
 */
export function listNumbered(
  sql: SqlStorage,
  q: IssueQuery,
): {
  items: Listed[];
  total: number;
} {
  const keys = record.issueKeys(sql, "");
  if (
    keys.folder === null ||
    q.pulls === true ||
    (q.milestone !== undefined && q.milestone !== "none")
  ) {
    const r = listIssues(sql, q);
    return {
      items: r.items.map((issue): Listed => ({ kind: "issue", issue })),
      total: r.total,
    };
  }
  const db = issueFilter(q);
  const fp = filePart(sql, keys, {
    project: undefined,
    assignee: q.assignee?.replace(/^@/, "").toLowerCase(),
    labels: (q.labels ?? []).map((l) => l.toLowerCase()),
    author: q.creator?.replace(/^@/, "").toLowerCase(),
    mentioned: q.mentioned,
  });
  const fileKey =
    q.sort === "updated"
      ? "updated"
      : q.sort === "comments"
        ? "comments"
        : "number";
  const fileWhere = [
    "number IS NOT NULL",
    ...(q.state === "open"
      ? ["closed = 0"]
      : q.state === "closed"
        ? ["closed = 1"]
        : []),
    ...(q.since !== undefined ? ["updated >= ?"] : []),
  ].join(" AND ");
  const union = `SELECT 'issue' AS kind, i.number AS number, NULL AS path, ${db.key} AS k FROM issues i ${db.w}
    UNION ALL
    SELECT 'file' AS kind, number, path, ${fileKey} AS k FROM (${fp.select} ${fp.from}) WHERE ${fileWhere}`;
  const bound = [
    ...db.args,
    ...fp.closedArgs,
    ...fp.fromArgs,
    ...fp.args,
    ...(q.since !== undefined ? [q.since] : []),
  ];
  const dir = q.direction === "asc" ? "ASC" : "DESC";
  const rows = sql
    .exec<{ kind: "issue" | "file"; number: number; path: string | null }>(
      `SELECT kind, number, path FROM (${union}) ORDER BY k ${dir}, number ${dir} LIMIT ? OFFSET ?`,
      ...bound,
      q.perPage,
      (q.page - 1) * q.perPage,
    )
    .toArray();
  const total = sql
    .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM (${union})`, ...bound)
    .one().n;
  const issues = new Map(
    issuesNumbered(
      sql,
      rows.filter((r) => r.kind === "issue").map((r) => r.number),
    ).map((i) => [i.number, i]),
  );
  const paths = rows.flatMap((r) =>
    r.kind === "file" && r.path !== null ? [r.path] : [],
  );
  const files = new Map(
    paths.length === 0
      ? []
      : sql
          .exec<Row & { body: string }>(
            `${fp.select}, i.body AS body ${fp.from.replace(/ WHERE .*$/s, "")} WHERE i.kind = 'issue' AND i.path IN (SELECT value FROM json_each(?))`,
            ...fp.closedArgs,
            ...fp.fromArgs,
            JSON.stringify(paths),
          )
          .toArray()
          .map((r) => [r.path ?? "", r]),
  );
  return {
    items: rows.flatMap((r): Listed[] => {
      if (r.kind === "issue") {
        const issue = issues.get(r.number);
        return issue === undefined ? [] : [{ kind: "issue", issue }];
      }
      const f = files.get(r.path ?? "");
      return f === undefined
        ? []
        : [
            {
              kind: "file",
              number: r.number,
              subject: subjectOf(f),
              markdown: f.body,
            },
          ];
    }),
    total,
  };
}

function subjectOf(r: Row): Subject {
  const author =
    r.kind === "file"
      ? whoOf(r.author, r.pusher)
      : r.author === null
        ? null
        : dbWho(r.author, r.author_kind ?? "agent");
  const due = record.dueOf(r.due);
  return {
    id: r.kind === "file" ? `file:${r.path ?? ""}` : `issue:${r.number ?? 0}`,
    kind: r.kind,
    diverged: r.diverged === 1,
    title: r.title,
    state: r.closed === 1 ? "closed" : "open",
    due,
    past_due: record.pastDue(due, r.closed !== 1),
    column: r.col === null ? null : String(r.col),
    rank: rankOf(r.rnk === null ? null : String(r.rnk)),
    assignees: (JSON.parse(r.assignees) as unknown[])
      .filter((x): x is string => typeof x === "string")
      .map((a) => a.replace(/^@/, "")),
    labels: (JSON.parse(r.labels) as unknown[]).filter(
      (x): x is string => typeof x === "string",
    ),
    author,
    created: r.created === null ? null : iso(r.created),
    updated: whenKnown(r.updated),
    comments: r.comments,
    path: r.path,
    project: r.project,
    branch: r.branch,
    number: r.number,
  };
}

/** Where a write to a file subject goes: the issue's branch. */
export type FileTarget = {
  /** refs/heads/<branch>, or null for the default branch (the caller resolves it). */
  ref: string | null;
  /** A new issue's folder; null for an existing issue. */
  dir: string | null;
  /** An existing issue's title, for its commit messages; "" for a new one. */
  title: string;
  /** The board's column key and the value that closes an issue (record.ts issueKeys). */
  column: string;
  /** Null when the schema lists no state values: nothing closes. */
  closed: string | null;
  /** A new issue's column value (record.ts issueKeys); null when the schema lists none. */
  opened: string | null;
  /** The schema's columns in order (record.ts issueKeys); [] when it lists none. */
  states: string[];
  /** The schema's parent key (`parent` unless x-githost renames it). */
  parent: string;
};

/** The issue file's branch, or null when the index doesn't hold it. One read. */
export function issueTarget(sql: SqlStorage, path: string): FileTarget | null {
  const r = sql
    .exec<{ branch: string | null; title: string; project: string }>(
      "SELECT branch, title, project FROM record_issues WHERE path = ? AND kind = 'issue'",
      path,
    )
    .toArray()[0];
  const keys = r === undefined ? null : record.issueKeys(sql, r.project);
  return r === undefined || keys === null
    ? null
    : {
        ref: r.branch === null ? null : `refs/heads/${r.branch}`,
        dir: null,
        title: r.title,
        column: keys.column,
        closed: keys.closed,
        opened: keys.opened,
        states: keys.states,
        parent: keys.parent,
      };
}

/**
 * Where a new issue in `project` goes: `<project>/<folder>/`, on the project's branch when it has
 * one. Null without `issues:` or without that project.
 */
export function newIssueTarget(
  sql: SqlStorage,
  project: string,
): FileTarget | null {
  const keys = record.issueKeys(sql, project);
  if (keys.folder === null) return null;
  const common = {
    title: "",
    column: keys.column,
    closed: keys.closed,
    opened: keys.opened,
    states: keys.states,
    parent: keys.parent,
  };
  if (project === "") return { dir: keys.folder, ref: null, ...common };
  const p = sql
    .exec<{ branch: string | null }>(
      "SELECT json_extract(body, '$.branch.name') AS branch FROM record_projects WHERE path = ?",
      project,
    )
    .toArray()[0];
  if (p === undefined) return null;
  return {
    ...common,
    dir: `${project}/${keys.folder}`,
    ref: p.branch === null ? null : `refs/heads/${p.branch}`,
  };
}

/** Which of `paths` (≤ a batch's) are issue files the index holds. One read. */
export function knownIssues(
  sql: SqlStorage,
  paths: readonly string[],
): string[] {
  if (paths.length === 0) return [];
  return sql
    .exec<{ path: string }>(
      "SELECT path FROM record_issues WHERE kind = 'issue' AND path IN (SELECT value FROM json_each(?))",
      JSON.stringify(paths),
    )
    .toArray()
    .map((r) => r.path);
}

/** Rows a subtree count reads at most, and how deep it follows parents (cycles stop there too). */
export const SUBTREE_ROWS = 1000;
const SUBTREE_DEPTH = 32;
/** Late children (open, due after their parent) a subject lists, earliest first; `late_more` past them. */
const LATE_SHOWN = 20;

/** The parent an issue file names (its `parent` column), and whether it's there or where it went. */
function parentRef(sql: SqlStorage, path: string): ParentRef | null {
  const named = sql
    .exec<{ parent: string | null; project: string; front: string }>(
      "SELECT parent, project, front FROM record_issues WHERE path = ? AND kind = 'issue'",
      path,
    )
    .toArray()[0];
  if (named === undefined) return null;
  // The link from the file, else the same path from the top, else the value as written.
  const shown = record.shownParent(sql, {
    project: named.project,
    front: record.storedFront(named.front),
    parent: named.parent,
  });
  if (shown === null) return null;
  const p = shown.path;
  const row = sql
    .exec<{ project: string; title: string; front: string }>(
      "SELECT project, title, front FROM record_issues WHERE path = ? AND kind = 'issue'",
      p,
    )
    .toArray()[0];
  if (row === undefined) {
    // Where a rename took it: keyed on the link's own resolution, as the rename recorded it.
    const to = sql
      .exec<{ to_path: string }>(
        `SELECT r.to_path FROM record_renames r JOIN record_issues i ON i.path = r.to_path AND i.kind = 'issue'
         WHERE r.from_path = ?`,
        named.parent ?? p,
      )
      .toArray()[0]?.to_path;
    return {
      path: p,
      found: false,
      title: null,
      state: null,
      moved_to: to ?? null,
    };
  }
  const keys = record.issueKeys(sql, row.project);
  const front = JSON.parse(row.front) as Record<string, string | string[]>;
  const col = first(front[keys.column]);
  return {
    path: p,
    found: true,
    title: row.title,
    state: col !== null && col === keys.closed ? "closed" : "open",
    moved_to: null,
  };
}

/**
 * An issue file's children: its direct children (≤ PAGE), and its subtree's states counted by
 * the parent's state key, at most SUBTREE_ROWS issues and SUBTREE_DEPTH levels deep. Three
 * indexed reads, no subrequests.
 */
function childrenOf(
  sql: SqlStorage,
  path: string,
  keys: record.IssueKeys | null,
  /** This issue's own date: open children due after it are `late`. */
  due: string | null,
): Children {
  const column = keys?.column ?? "state";
  const closedValue = keys?.closed ?? null;
  const at = [`$."${column}"[0]`, `$."${column}"`];
  const counts: Record<string, number> = {};
  let total = 0;
  let closed = 0;
  for (const r of sql
    .exec<{ v: string | null; n: number }>(
      `WITH RECURSIVE sub(path, depth) AS (
         SELECT path, 1 FROM record_issues WHERE kind = 'issue' AND parent = ?
         UNION
         SELECT i.path, sub.depth + 1 FROM record_issues i JOIN sub ON i.parent = sub.path
         WHERE i.kind = 'issue' AND sub.depth < ?
         LIMIT ?
       )
       SELECT COALESCE(json_extract(r.front, ?), json_extract(r.front, ?)) AS v, COUNT(*) AS n
       FROM record_issues r WHERE r.kind = 'issue' AND r.path IN (SELECT path FROM sub) AND r.path != ?
       GROUP BY v`,
      path,
      SUBTREE_DEPTH,
      SUBTREE_ROWS,
      at[0],
      at[1],
      path,
    )
    .toArray()) {
    const v = r.v === null ? "" : String(r.v);
    counts[v] = (counts[v] ?? 0) + r.n;
    total += r.n;
    if (closedValue !== null && v === closedValue) closed += r.n;
  }
  const direct = sql
    .exec<{ path: string; title: string; front: string }>(
      "SELECT path, title, front FROM record_issues WHERE kind = 'issue' AND parent = ? ORDER BY path LIMIT ?",
      path,
      PAGE + 1,
    )
    .toArray();
  // Open children due after this one, by date: a fourth indexed read, only with a date.
  const dueKey = keys?.due ?? "due";
  const late =
    due === null || !/^[A-Za-z0-9_-]{1,64}$/.test(dueKey)
      ? []
      : sql
          .exec<{ path: string; title: string; due: string }>(
            `SELECT path, title, d AS due FROM (
               SELECT path, title, front,
                 CAST(COALESCE(json_extract(front, '$."${dueKey}"[0]'), json_extract(front, '$."${dueKey}"')) AS TEXT) AS d,
                 CAST(COALESCE(json_extract(front, ?), json_extract(front, ?)) AS TEXT) AS s
               FROM record_issues WHERE kind = 'issue' AND parent = ?
             )
             WHERE d GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]' AND d > ? AND (? IS NULL OR s IS NOT ?)
             ORDER BY d, path LIMIT ?`,
            at[0],
            at[1],
            path,
            due,
            closedValue,
            closedValue,
            LATE_SHOWN + 1,
          )
          .toArray();
  const stale = sql
    .exec<{ path: string; n: number }>(
      `SELECT path, COUNT(*) OVER () AS n FROM record_issues
       WHERE kind = 'issue' AND parent IN (SELECT from_path FROM record_renames WHERE to_path = ?)
       ORDER BY path LIMIT ?`,
      path,
      PAGE,
    )
    .toArray();
  return {
    total,
    // The recursive read stops at SUBTREE_ROWS: reaching it means there may be more.
    incomplete: total >= SUBTREE_ROWS,
    counts,
    closed,
    items: direct.slice(0, PAGE).map((d) => {
      const front = JSON.parse(d.front) as Record<string, string | string[]>;
      const col = first(front[column]);
      return {
        id: `file:${d.path}`,
        title: d.title,
        state: col !== null && col === closedValue ? "closed" : "open",
        column: col,
        assignees: list(front["assignees"]).map((a) => a.replace(/^@/, "")),
        due: record.dueOf(front[dueKey]),
      };
    }),
    more: direct.length > PAGE,
    late: late.slice(0, LATE_SHOWN).map((l) => ({
      id: `file:${l.path}`,
      title: l.title,
      due: l.due,
    })),
    late_more: late.length > LATE_SHOWN,
    stale: { count: stale[0]?.n ?? 0, paths: stale.map((r) => r.path) },
  };
}

/** An open issue whose title shares words with a new one: a hint that it may be a duplicate. */
export type Similar = {
  path: string;
  title: string;
  state: "open";
  project: string;
};

/** Similar issues a new one lists, at most; and the open issues a check reads, at most. */
export const SIMILAR = 5;
const SIMILAR_SCAN = 500;

/** Words too common to say two titles are alike. */
const STOP = new Set(
  "a an and are as at be by can for from has have in into is it its of on or our should that the their this to was we when where which with without".split(
    " ",
  ),
);

/**
 * A word's plain form, so forms of one word match: a plural's `-s`/`-es`/`-ies`, then `-ing` or
 * `-ed`, a doubled last consonant, and a final `e` come off (drag, drags, dragging and dragged are
 * all `drag`; close and closed `clos`). Small and deterministic, not a stemmer: what's left is a
 * prefix of the word, but for `-ies`, whose `y` replaces the `i`.
 */
export function fold(word: string): string {
  let w = word;
  if (w.length > 4 && w.endsWith("ies")) w = `${w.slice(0, -3)}y`;
  else if (/(?:ss|x|z|ch|sh)es$/.test(w)) w = w.slice(0, -2);
  else if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss"))
    w = w.slice(0, -1);
  if (w.length >= 6 && w.endsWith("ing")) w = w.slice(0, -3);
  else if (w.length >= 5 && w.endsWith("ed")) w = w.slice(0, -2);
  if (/([b-df-hj-np-tv-z])\1$/.test(w)) w = w.slice(0, -1);
  if (w.length > 3 && w.endsWith("e")) w = w.slice(0, -1);
  return w;
}

/** A title's significant words, folded: lowercase letters and digits, three or more, not common. */
export function titleWords(title: string): string[] {
  return Array.from(
    new Set(
      title
        .normalize("NFKD")
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((w) => w.length >= 3 && !STOP.has(w))
        .map(fold),
    ),
  ).slice(0, 8);
}

/**
 * What a candidate's title must contain for a folded word to match it: the fold less its last
 * letter (at least two), a prefix of every form that folds to it, so the query finds them all.
 */
const needle = (w: string): string => w.slice(0, Math.max(2, w.length - 1));

/**
 * For each title, the open issue files (any project) whose titles share the most significant words
 * with it, at most SIMILAR, most shared first: at least two words, or every word of a shorter
 * title. One query on the index, reading at most SIMILAR_SCAN of the newest open candidates that
 * share any word; a hint, never a refusal (docs/api/record.md "Writing a conversation").
 */
export function similarIssues(sql: SqlStorage, titles: string[]): Similar[][] {
  const words = titles.map(titleWords);
  const all = Array.from(new Set(words.flat().map(needle)));
  if (all.length === 0) return titles.map(() => []);
  const rows = sql
    .exec<{ path: string; title: string; project: string; front: string }>(
      `SELECT path, title, project, front FROM record_issues
       WHERE kind = 'issue' AND EXISTS (
         SELECT 1 FROM json_each(?) w WHERE instr(lower(title), w.value) > 0)
       ORDER BY at DESC LIMIT ?`,
      JSON.stringify(all),
      SIMILAR_SCAN,
    )
    .toArray();
  const keys = new Map<string, record.IssueKeys | null>();
  const closed = (project: string, front: string): boolean => {
    let k = keys.get(project);
    if (k === undefined)
      keys.set(project, (k = record.issueKeys(sql, project)));
    const v = (JSON.parse(front) as Record<string, string | string[]>)[
      k?.column ?? "state"
    ];
    const s = typeof v === "string" ? v : v?.[0];
    return k?.closed !== null && k?.closed !== undefined && s === k.closed;
  };
  const open = rows.filter((r) => !closed(r.project, r.front));
  return words.map((want) => {
    const need = Math.min(2, want.length);
    return open
      .map((r) => ({ r, n: shared(want, r.title) }))
      .filter((x) => need > 0 && x.n >= need)
      .sort((a, b) =>
        b.n !== a.n ? b.n - a.n : a.r.path.localeCompare(b.r.path),
      )
      .slice(0, SIMILAR)
      .map(({ r }) => ({
        path: r.path,
        title: r.title,
        state: "open",
        project: r.project,
      }));
  });
}

/** How many of a new title's folded words another title has. */
function shared(want: string[], title: string): number {
  const have = new Set(titleWords(title));
  return want.filter((w) => have.has(w)).length;
}

/**
 * A batch checks itself: for each new issue, the earlier ones in the same batch whose titles match
 * it by similarIssues' rule, nearest first. No read: the titles are the batch's.
 */
export function similarWithin(
  made: { title: string; path: string; project: string }[],
): Similar[][] {
  return made.map((m, i) => {
    const want = titleWords(m.title);
    const need = Math.min(2, want.length);
    return made
      .slice(0, i)
      .filter((e) => need > 0 && shared(want, e.title) >= need)
      .reverse()
      .map((e) => ({
        path: e.path,
        title: e.title,
        state: "open" as const,
        project: e.project,
      }));
  });
}

/**
 * An issue file's history as timeline events, newest first as the history is (record.ts
 * subjectHistory): each commit's changes to state, assignees, labels and rank, as a database
 * issue's timeline names them: `closed`, `reopened`, `moved` (another state: `from`, `to`),
 * `assigned` and `unassigned` (`assignee`), `labeled` and `unlabeled` (`label`), and `reordered`
 * (rank: `from`, `to`). The commit that created the file is the opening entry, so it adds none.
 */
function fileEvents(h: record.History, keys: record.IssueKeys | null): Event[] {
  // The history tracks these four keys by name (issues.rs HISTORY_KEYS), whatever x-githost names.
  const [column, order] = ["state", "rank"];
  const one = (v: string | string[] | null | undefined): string | null =>
    v === null || v === undefined
      ? null
      : typeof v === "string"
        ? v
        : (v[0] ?? null);
  const many = (v: string | string[] | null | undefined): string[] =>
    v === null || v === undefined ? [] : typeof v === "string" ? [v] : v;
  const out: Event[] = [];
  h.entries.forEach((e, i) => {
    // The oldest entry, when the history reaches back to it, created the file: the opening.
    if (h.earlier === null && i === h.entries.length - 1) return;
    const who: Who = {
      login: e.author.login,
      name: e.author.name,
      kind: null,
      pushed_by:
        e.pushed_by !== null &&
        e.pushed_by.toLowerCase() !== e.author.login?.toLowerCase()
          ? e.pushed_by
          : null,
    };
    const at = e.at;
    const state = e.changed[column];
    if (state !== undefined) {
      const [from, to] = [one(state.old), one(state.new)];
      const closed = keys?.closed ?? null;
      if (closed !== null && to === closed && from !== closed)
        out.push({ kind: "closed", who, at });
      else if (closed !== null && from === closed && to !== closed)
        out.push({ kind: "reopened", who, at, to });
      else if (from !== to) out.push({ kind: "moved", who, at, from, to });
    }
    for (const [key, kind] of [
      ["assignees", "assigned"],
      ["labels", "labeled"],
    ] as const) {
      const c = e.changed[key];
      if (c === undefined) continue;
      const [was, now] = [many(c.old), many(c.new)];
      const name = (x: string) => x.replace(/^@/, "");
      const field = key === "assignees" ? "assignee" : "label";
      for (const x of now)
        if (!was.includes(x))
          out.push({
            kind,
            who,
            at,
            [field]: key === "assignees" ? name(x) : x,
          });
      for (const x of was)
        if (!now.includes(x))
          out.push({
            kind: `un${kind}`,
            who,
            at,
            [field]: key === "assignees" ? name(x) : x,
          });
    }
    const rank = e.changed[order];
    if (rank !== undefined && one(rank.old) !== one(rank.new))
      out.push({
        kind: "reordered",
        who,
        at,
        from: one(rank.old),
        to: one(rank.new),
      });
  });
  return out;
}
