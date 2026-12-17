// The record aspect's tables (migrations/record). Only this module writes them. Every read is
// bounded: a page of projects, files or comments, the last HISTORY_KEEP history entries.
import type * as Acts from "../acts/acts.ts";
import type { SqlStorage, SqlStorageValue } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import type * as Issues from "../issues/issues.ts";
import type * as Repo from "../repo/repo.ts";
import migration0001 from "../../migrations/record/0001-record.sql";
import migration0002 from "../../migrations/record/0002-board.sql";
import migration0003 from "../../migrations/record/0003-noted.sql";
import migration0004 from "../../migrations/record/0004-reach.sql";
import migration0005 from "../../migrations/record/0005-board-index.sql";
import migration0006 from "../../migrations/record/0006-decision-feed.sql";
import migration0007 from "../../migrations/record/0007-parent.sql";
import migration0008 from "../../migrations/record/0008-renames.sql";
import migration0009 from "../../migrations/record/0009-assigned-by.sql";
import migration0010 from "../../migrations/record/0010-parent-from-top.sql";
import migration0011 from "../../migrations/record/0011-changed-keys.sql";
import migration0012 from "../../migrations/record/0012-workers.sql";
import migration0013 from "../../migrations/record/0013-unfound.sql";
import * as Record_ from "./record.ts";

const migrations: readonly Migration[] = [
  { aspect: "record", version: 1, name: "record", sql: migration0001 },
  { aspect: "record", version: 2, name: "board", sql: migration0002 },
  { aspect: "record", version: 3, name: "noted", sql: migration0003 },
  { aspect: "record", version: 4, name: "reach", sql: migration0004 },
  { aspect: "record", version: 5, name: "board-index", sql: migration0005 },
  { aspect: "record", version: 6, name: "decision-feed", sql: migration0006 },
  { aspect: "record", version: 7, name: "parent", sql: migration0007 },
  { aspect: "record", version: 8, name: "renames", sql: migration0008 },
  { aspect: "record", version: 9, name: "assigned-by", sql: migration0009 },
  {
    aspect: "record",
    version: 10,
    name: "parent-from-top",
    sql: migration0010,
  },
  { aspect: "record", version: 11, name: "changed-keys", sql: migration0011 },
  { aspect: "record", version: 12, name: "workers", sql: migration0012 },
  { aspect: "record", version: 13, name: "unfound", sql: migration0013 },
];

/** A file's row as stored; the two tables (live and a rebuild's staging) share it. */
type FileRow = {
  readonly path: string;
  readonly project: string;
  readonly kind: Record_.FileKind;
  readonly issue: string | null;
  readonly title: string;
  readonly front: string;
  readonly state: string | null;
  readonly body: string;
  readonly body_truncated: number;
  readonly branch: string | null;
  readonly diverged: number;
  readonly oid: string | null;
  readonly added_sha: string | null;
  readonly added_at: number | null;
  readonly added_by: string | null;
  readonly changed_sha: string | null;
  readonly changed_at: number | null;
  readonly changed_by: string | null;
  readonly decided_sha: string | null;
  readonly decided_at: number | null;
  readonly decided_by: string | null;
  readonly known: number;
  readonly feedback_sha: string | null;
  readonly feedback_at: number | null;
  readonly feedback_by: string | null;
  readonly built_from: string;
  /** An issue's parent in use (RecordBoard.parentNamed, settled by settleParents); else null. */
  readonly parent: string | null;
  /** Its parent key's value as written: what a parent in neither place is shown as. */
  readonly parent_written: string | null;
  /** A value that resolves two ways: the link from the file and the path from the top; else null. */
  readonly parent_rel: string | null;
  readonly parent_top: string | null;
  /** The values its last indexed change touched (JSON; "#title", "#body"), or null: none to compare. */
  readonly changed_keys: string | null;
};

type Table = "record_files" | "record_files_next";

const FILE_COLUMNS =
  "path, project, kind, issue, title, front, state, body, body_truncated, branch, diverged, oid, " +
  "added_sha, added_at, added_by, changed_sha, changed_at, changed_by, decided_sha, decided_at, " +
  "decided_by, known, feedback_sha, feedback_at, feedback_by, built_from, parent, " +
  "parent_written, parent_rel, parent_top, changed_keys";

// ---- meta ----

type MetaKey =
  | "gen"
  | "armed"
  | "places"
  | "issues_from"
  | "issues_sig"
  | "issues_sources"
  | "issues_cursor"
  | "issues_build"
  | "issues_build_sources"
  /** A page of the running rebuild came back cut short by the engine's budget: don't prune on it. */
  | "issues_build_truncated"
  | "build_tips"
  /** The decision feed's last version (record-feed.ts): each step's is past it. */
  | "feed_v"
  /** When the feed's step was queued: one at a time, replaced when it's older than a minute. */
  | "feed_armed"
  /** The last file a pass sought the adding commit of (record-ops applyFound); absent: from the start. */
  | "seek_after"
  /** The sweep under way has found some. */
  | "seek_found"
  /** A whole sweep found none: passes seek no more until a rebuild. */
  | "seek_idle";

function metaGet(sql: SqlStorage, k: MetaKey): string | undefined {
  return sql
    .exec<{ v: string }>("SELECT v FROM record_meta WHERE k = ?", k)
    .toArray()[0]?.v;
}

function metaSet(sql: SqlStorage, k: MetaKey, v: string | undefined): void {
  if (v === undefined) sql.exec("DELETE FROM record_meta WHERE k = ?", k);
  else
    sql.exec(
      "INSERT INTO record_meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v",
      k,
      v,
    );
}

/** The ref generation: bumped by every branch update, compared after a pass. */
function gen(sql: SqlStorage): number {
  return Number(metaGet(sql, "gen") ?? 0);
}

function bumpGen(sql: SqlStorage): void {
  sql.exec(
    "INSERT INTO record_meta (k, v) VALUES ('gen', '1') ON CONFLICT (k) DO UPDATE SET v = CAST(v AS INTEGER) + 1",
  );
}

// ---- summary and projects ----

type SummaryRow = {
  readonly githost: number;
  readonly body: string;
  readonly gen: number;
  readonly computed_at: number;
};

function selectSummary(sql: SqlStorage): SummaryRow | undefined {
  return sql
    .exec<SummaryRow>(
      "SELECT githost, body, gen, computed_at FROM record_summary WHERE id = 1",
    )
    .toArray()[0];
}

/** Whether the last pass found `.githost/config` on the default branch (false before any pass). */
function hasRecord(sql: SqlStorage): boolean {
  return (
    sql
      .exec<{ readonly githost: number }>(
        "SELECT githost FROM record_summary WHERE id = 1",
      )
      .toArray()[0]?.githost === 1
  );
}

function putSummary(
  sql: SqlStorage,
  githost: boolean,
  body: Record_.Stored | null,
  g: number,
  now: number,
): void {
  sql.exec(
    "INSERT OR REPLACE INTO record_summary (id, githost, body, gen, computed_at) VALUES (1, ?, ?, ?, ?)",
    githost ? 1 : 0,
    JSON.stringify(body),
    g,
    now,
  );
}

/** A project as a pass stores it: its facts, status document and activity. */
interface StoredProject {
  readonly project: Record_.Project;
  readonly doc: Record_.Doc | null;
  readonly activity: readonly Record_.Activity[];
}

/** Replace the projects whole (at most 500, record.rs MAX_PROJECTS). */
function replaceProjects(
  sql: SqlStorage,
  projects: readonly StoredProject[],
): void {
  sql.exec("DELETE FROM record_projects");
  for (const p of projects)
    sql.exec(
      "INSERT INTO record_projects (path, parent, last_at, body, doc, activity) VALUES (?, ?, ?, ?, ?, ?)",
      p.project.path,
      p.project.parent,
      p.project.last?.at ?? null,
      JSON.stringify(p.project),
      p.doc === null ? null : JSON.stringify(p.doc),
      JSON.stringify(p.activity),
    );
}

/** The agents whose commits a pass read, kept: seen again, each is the latest. */
function putWorkers(
  sql: SqlStorage,
  accounts: readonly Repo.AccountId[],
  now: number,
): void {
  if (accounts.length === 0) return;
  sql.exec(
    "INSERT INTO record_workers (account_id, seen_at) SELECT value, ? FROM json_each(?) WHERE true " +
      "ON CONFLICT (account_id) DO UPDATE SET seen_at = excluded.seen_at",
    now,
    JSON.stringify(accounts),
  );
}

/** The agents who have worked here, the latest first, at most Record.WORKERS. */
function selectWorkers(sql: SqlStorage): Repo.AccountId[] {
  return sql
    .exec<{ account_id: number }>(
      "SELECT account_id FROM record_workers ORDER BY seen_at DESC, account_id DESC LIMIT ?",
      Record_.WORKERS,
    )
    .toArray()
    .map((r) => r.account_id);
}

type ProjectRow = {
  readonly body: string;
  readonly doc: string | null;
  readonly activity: string;
};

function parseProject(r: ProjectRow): StoredProject {
  return {
    project: JSON.parse(r.body) as Record_.Project,
    doc: r.doc === null ? null : (JSON.parse(r.doc) as Record_.Doc),
    activity: JSON.parse(r.activity) as Record_.Activity[],
  };
}

function selectProject(
  sql: SqlStorage,
  path: string,
): StoredProject | undefined {
  const r = sql
    .exec<ProjectRow>(
      "SELECT body, doc, activity FROM record_projects WHERE path = ?",
      path,
    )
    .toArray()[0];
  return r === undefined ? undefined : parseProject(r);
}

/**
 * Everything strictly below project `p`, as a range on the path key (the root: every other path):
 * `p/` sorts just before its descendants and `p0` (the code point after '/') just after them.
 */
function belowRange(p: string): {
  readonly where: string;
  readonly args: string[];
} {
  return p === ""
    ? { where: "path != ''", args: [] }
    : { where: "path > ? AND path < ?", args: [p + "/", p + "0"] };
}

/** The projects directly below `parent`, most recently active first, at most `limit`, and how many. */
function selectChildren(
  sql: SqlStorage,
  parent: string,
  limit: number,
): { readonly items: Record_.ProjectPage[]; readonly total: number } {
  const items = sql
    .exec<ProjectRow & { readonly below: number }>(
      "SELECT body, doc, activity, " +
        "(SELECT COUNT(*) FROM record_projects d WHERE d.path > c.path || '/' AND d.path < c.path || '0') AS below " +
        "FROM record_projects c WHERE parent = ? ORDER BY last_at DESC NULLS LAST, path LIMIT ?",
      parent,
      limit,
    )
    .toArray()
    .map((r) => ({ ...parseProject(r).project, below: r.below }));
  const total = sql
    .exec<{ n: number }>(
      "SELECT COUNT(*) AS n FROM record_projects WHERE parent = ?",
      parent,
    )
    .one().n;
  return { items, total };
}

/** Projects at and below `under` (the root: every one), by path after `after` (null: from the first), at most `limit`. */
function selectProjects(
  sql: SqlStorage,
  under: string,
  after: string | null,
  limit: number,
): Record_.ProjectPage[] {
  const b = belowRange(under);
  return sql
    .exec<ProjectRow & { readonly below: number }>(
      "SELECT body, doc, activity, " +
        "(SELECT COUNT(*) FROM record_projects d WHERE CASE WHEN c.path = '' THEN d.path != '' " +
        "ELSE d.path > c.path || '/' AND d.path < c.path || '0' END) AS below " +
        "FROM record_projects c WHERE (c.path = ? OR (" +
        b.where.replaceAll("path", "c.path") +
        ")) AND (? IS NULL OR c.path > ?) ORDER BY c.path LIMIT ?",
      under,
      ...b.args,
      after,
      after,
      limit,
    )
    .toArray()
    .map((r) => ({ ...parseProject(r).project, below: r.below }));
}

/** How many projects are below `p`, at any depth (at most 500, record.rs MAX_PROJECTS). */
function countBelow(sql: SqlStorage, p: string): number {
  const b = belowRange(p);
  return sql
    .exec<{ n: number }>(
      "SELECT COUNT(*) AS n FROM record_projects WHERE " + b.where,
      ...b.args,
    )
    .one().n;
}

/** The activity of the projects below `p` (each project's own, at most 20 commits). */
function selectActivityBelow(sql: SqlStorage, p: string): Record_.Activity[] {
  const b = belowRange(p);
  return sql
    .exec<{ activity: string }>(
      "SELECT activity FROM record_projects WHERE " + b.where,
      ...b.args,
    )
    .toArray()
    .flatMap((r) => JSON.parse(r.activity) as Record_.Activity[]);
}

// ---- files ----

/** The fields a pass writes for one file (FileRow). */
type FileInput = FileRow;

function putFile(sql: SqlStorage, table: Table, f: FileInput): void {
  sql.exec(
    "INSERT OR REPLACE INTO " +
      table +
      " (" +
      FILE_COLUMNS +
      ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    f.path,
    f.project,
    f.kind,
    f.issue,
    f.title,
    f.front,
    f.state,
    f.body,
    f.body_truncated,
    f.branch,
    f.diverged,
    f.oid,
    f.added_sha,
    f.added_at,
    f.added_by,
    f.changed_sha,
    f.changed_at,
    f.changed_by,
    f.decided_sha,
    f.decided_at,
    f.decided_by,
    f.known,
    f.feedback_sha,
    f.feedback_at,
    f.feedback_by,
    f.built_from,
    f.parent,
    f.parent_written,
    f.parent_rel,
    f.parent_top,
    f.changed_keys,
  );
}

/**
 * Each issue whose parent resolves two ways takes the one that's there: the link from the file
 * first, else the path from the top, else the link (where a rename's movedTo looks). After every
 * pass and noted write, since a parent can appear or go in any of them. One statement over the
 * rows with two candidates (record_files_parent_top).
 */
function settleParents(sql: SqlStorage): void {
  const there = (column: string) =>
    "EXISTS (SELECT 1 FROM record_files p WHERE p.path = record_files." +
    column +
    " AND p.kind = 'issue')";
  sql.exec(
    "UPDATE record_files SET parent = CASE WHEN " +
      there("parent_rel") +
      " THEN parent_rel WHEN " +
      there("parent_top") +
      " THEN parent_top ELSE parent_rel END WHERE parent_top IS NOT NULL",
  );
}

function deleteFile(sql: SqlStorage, path: string): void {
  sql.exec("DELETE FROM record_files WHERE path = ?", path);
}

/** The live row for `path` (or, while a rebuild stages, its staged one). */
function selectFileRow(
  sql: SqlStorage,
  table: Table,
  path: string,
): FileRow | undefined {
  return sql
    .exec<FileRow & Record<string, SqlStorageValue>>(
      "SELECT " + FILE_COLUMNS + " FROM " + table + " WHERE path = ?",
      path,
    )
    .toArray()[0];
}

/**
 * Up to `limit` issue and comment files on the default branch with no adding commit, after `after`
 * in path order (migration 13's index), each with its blob where its version's commit is missing too.
 */
function selectUnfound(
  sql: SqlStorage,
  after: string,
  limit: number,
): { path: string; oid: string | null }[] {
  return sql
    .exec<{ path: string; oid: string | null }>(
      "SELECT path, CASE WHEN changed_at IS NULL THEN oid END AS oid FROM record_files INDEXED BY record_files_unfound " +
        "WHERE added_at IS NULL AND kind IN ('issue', 'comment') AND branch IS NULL AND path > ? ORDER BY path LIMIT ?",
      after,
      limit,
    )
    .toArray();
}

/** A file's adding commit, found later (applyFound): only where the row has none. */
function fillAdded(
  sql: SqlStorage,
  path: string,
  sha: string | null,
  at: number | null,
  by: string | null,
): void {
  sql.exec(
    "UPDATE record_files SET added_sha = ?, added_at = ?, added_by = ? WHERE path = ? AND added_at IS NULL",
    sha,
    at,
    by,
    path,
  );
}

/** The commit that made a file's version, found later: only where the row has none. */
function fillChanged(
  sql: SqlStorage,
  path: string,
  sha: string | null,
  at: number | null,
  by: string | null,
): void {
  sql.exec(
    "UPDATE record_files SET changed_sha = ?, changed_at = ?, changed_by = ? WHERE path = ? AND changed_at IS NULL",
    sha,
    at,
    by,
    path,
  );
}

function clearNext(sql: SqlStorage): void {
  sql.exec("DELETE FROM record_files_next");
}

/** The issue files among `paths` on the default branch, with what their last change touched. One read. */
function selectIssueChanges(
  sql: SqlStorage,
  paths: readonly string[],
): { path: string; project: string; changed_keys: string | null }[] {
  return sql
    .exec<{ path: string; project: string; changed_keys: string | null }>(
      "SELECT path, project, changed_keys FROM record_files WHERE kind = 'issue' AND branch IS NULL AND path IN (SELECT value FROM json_each(?))",
      JSON.stringify(paths),
    )
    .toArray();
}

/** Every decision file in an index, with its front matter. */
function selectDecisionFronts(
  sql: SqlStorage,
  table: "record_files" | "record_files_next",
): { readonly path: string; readonly front: string }[] {
  return sql
    .exec<{ path: string; front: string }>(
      "SELECT path, front FROM " + table + " WHERE kind = 'decision'",
    )
    .toArray();
}

/**
 * A rebuild's last page: the staged files replace the live ones, except where githost wrote a file
 * (record_noted) after the tips the rebuild read: there the live row (or its absence, for a file it
 * deleted) is newer, and stays noted for the next pass to read. A noted file the rebuild read as it
 * is live (the same blob, or absent both) is settled, and no longer noted.
 */
function swapNext(sql: SqlStorage): void {
  sql.exec(
    "DELETE FROM record_noted WHERE path IN (SELECT n.path FROM record_noted n " +
      "LEFT JOIN record_files f ON f.path = n.path LEFT JOIN record_files_next x ON x.path = n.path " +
      "WHERE f.oid IS x.oid)",
  );
  sql.exec(
    "DELETE FROM record_files WHERE path NOT IN (SELECT path FROM record_noted)",
  );
  sql.exec(
    "INSERT INTO record_files (" +
      FILE_COLUMNS +
      ") SELECT " +
      FILE_COLUMNS +
      " FROM record_files_next WHERE path NOT IN (SELECT path FROM record_noted)",
  );
  sql.exec("DELETE FROM record_files_next");
}

/**
 * The index's files gone (issues turned off, or no default branch). Their history stays: it can't be
 * read again from git, and the state may be passing (a config typo, a branch pushed again). A
 * finished rebuild prunes what no file holds any more (pruneHistory).
 */
function clearFiles(sql: SqlStorage): void {
  sql.exec("DELETE FROM record_files");
  sql.exec("DELETE FROM record_files_next");
}

/** History for subjects no live file is: after a finished rebuild, when the index is whole again. */
function pruneHistory(sql: SqlStorage): void {
  sql.exec(
    "DELETE FROM record_history WHERE subject NOT IN (SELECT path FROM record_files)",
  );
}

/** A file row with its number (an issue's) and id (a comment's). */
type ListedRow = FileRow & {
  readonly number: number | null;
  readonly comment_id: number | null;
  readonly comment_reach: string | null;
};

/** Listed rows from record_files `f`, an index named by `indexedBy` ("" to let SQLite choose). */
const listedFrom = (indexedBy: string): string =>
  "SELECT " +
  FILE_COLUMNS.split(", ")
    .map((c) => "f." + c)
    .join(", ") +
  ", n.number AS number, c.id AS comment_id, c.reach AS comment_reach FROM record_files f " +
  indexedBy +
  "LEFT JOIN issue_numbers n ON n.kind = 'file' AND n.path = f.path " +
  "LEFT JOIN record_comment_ids c ON c.path = f.path";

const LISTED = listedFrom("");

/**
 * The issue files changed last, walked down record_files_changed (forced, and ordered as the index
 * is, so no sort of every issue before the limit).
 */
const RECENT_ISSUES =
  listedFrom("INDEXED BY record_files_changed ") +
  " WHERE f.kind = 'issue' ORDER BY f.changed_at DESC, f.path DESC LIMIT ?";

function selectListed(sql: SqlStorage, path: string): ListedRow | undefined {
  return sql
    .exec<ListedRow & Record<string, SqlStorageValue>>(
      LISTED + " WHERE f.path = ?",
      path,
    )
    .toArray()[0];
}

/** Files of a kind in `project` and below (all of them for the root ""), by path after `after`. */
/**
 * The files' filters as one clause (an issues list's label, assignee and opener) and its arguments.
 * A value matches in any case and with or without a leading `@`, as front matter writes logins; an
 * assignee also matches an agent named bare (`builder`) one way and by its login
 * (`owner/builder`) the other, as issue files name agents either way.
 */
type FileFilter = Pick<Record_.FilesQuery, "label" | "assignee" | "author">;

const FILTERED =
  " AND (? IS NULL OR EXISTS (SELECT 1 FROM json_each(f.front, '$.labels') l WHERE lower(ltrim(l.value, '@')) = lower(ltrim(?, '@'))))" +
  " AND (? IS NULL" +
  " OR (? = 'none' AND NOT EXISTS (SELECT 1 FROM json_each(f.front, '$.assignees')))" +
  " OR (? = '*' AND EXISTS (SELECT 1 FROM json_each(f.front, '$.assignees')))" +
  " OR (? NOT IN ('none', '*') AND EXISTS (SELECT 1 FROM json_each(f.front, '$.assignees') a, (SELECT lower(ltrim(?, '@')) AS w) q" +
  " WHERE lower(ltrim(a.value, '@')) = q.w" +
  " OR (instr(lower(ltrim(a.value, '@')), '/') = 0 AND instr(q.w, '/') > 0 AND substr(q.w, length(q.w) - length(lower(ltrim(a.value, '@')))) = '/' || lower(ltrim(a.value, '@')))" +
  " OR (instr(q.w, '/') = 0 AND instr(lower(ltrim(a.value, '@')), '/') > 0 AND substr(lower(ltrim(a.value, '@')), length(lower(ltrim(a.value, '@'))) - length(q.w)) = '/' || q.w))))" +
  " AND (? IS NULL OR json_extract(f.added_by, '$.accountId') = ?)";

function filterArgs(q: FileFilter): (string | number | null)[] {
  return [
    q.label,
    q.label,
    q.assignee,
    q.assignee,
    q.assignee,
    q.assignee,
    q.assignee,
    q.author,
    q.author,
  ];
}

function selectFiles(
  sql: SqlStorage,
  q: Record_.FilesQuery,
  closed: string,
): ListedRow[] {
  const under = q.project === "" ? "" : q.project + "/";
  return sql
    .exec<ListedRow & Record<string, SqlStorageValue>>(
      LISTED +
        " WHERE f.kind = ? AND (f.project = ? OR substr(f.project, 1, ?) = ?) AND f.path > ? " +
        "AND (? IS NULL OR f.state = ?) " +
        "AND (? IS NULL OR (? = 'closed') = (COALESCE(f.state, '') = ?))" +
        FILTERED +
        " ORDER BY f.path LIMIT ?",
      q.kind,
      q.project,
      under.length,
      under,
      q.after,
      q.state,
      q.state,
      q.is,
      q.is,
      closed,
      ...filterArgs(q),
      q.limit,
    )
    .toArray();
}

/** How many files of `kind` in `project` and below are open and closed (`state:` is `closed`). */
function countFiles(
  sql: SqlStorage,
  kind: "issue" | "decision",
  project: string,
  closed: string,
  filter: FileFilter = { label: null, assignee: null, author: null },
): { readonly open: number; readonly closed: number } {
  const u = underProject(project);
  const row = sql
    .exec<{ open: number; closed: number }>(
      "SELECT COALESCE(SUM(COALESCE(f.state, '') != ?), 0) AS open, " +
        "COALESCE(SUM(COALESCE(f.state, '') = ?), 0) AS closed FROM record_files f WHERE f.kind = ? AND " +
        u.where +
        FILTERED,
      closed,
      closed,
      kind,
      ...u.args,
      ...filterArgs(filter),
    )
    .one();
  return { open: row.open, closed: row.closed };
}

/** The `limit` issue files changed last (record_files_changed), newest first. */
function selectRecentIssues(sql: SqlStorage, limit: number): ListedRow[] {
  return sql
    .exec<ListedRow & Record<string, SqlStorageValue>>(RECENT_ISSUES, limit)
    .toArray();
}

/** `f.project` is `project` or below it: the clause and its arguments (the root's is everything). */
function underProject(project: string): {
  readonly where: string;
  readonly args: (string | number)[];
} {
  const under = project === "" ? "" : project + "/";
  return {
    where: "(f.project = ? OR substr(f.project, 1, ?) = ?)",
    args: [project, under.length, under],
  };
}

/** A decision is open while its `decided:` is empty (a list's first item read as its value). */
const OPEN_DECISION =
  "TRIM(COALESCE(json_extract(f.front, '$.decided[0]'), json_extract(f.front, '$.decided'), '')) = ''";

/**
 * Decisions in `project` and below, open or decided: open ones newest first, decided ones most
 * recently decided first (unknown last). At most `limit`.
 */
function selectDecisions(
  sql: SqlStorage,
  project: string,
  open: boolean,
  limit: number,
): ListedRow[] {
  const u = underProject(project);
  return sql
    .exec<ListedRow & Record<string, SqlStorageValue>>(
      LISTED +
        " WHERE f.kind = 'decision' AND " +
        u.where +
        (open
          ? " AND " +
            OPEN_DECISION +
            " ORDER BY f.changed_at IS NULL, f.changed_at DESC, f.path"
          : " AND NOT " +
            OPEN_DECISION +
            " ORDER BY f.decided_at IS NULL, f.decided_at DESC, f.path") +
        " LIMIT ?",
      ...u.args,
      limit,
    )
    .toArray();
}

/** How many decisions in `project` and below are open. */
function countOpenDecisions(sql: SqlStorage, project: string): number {
  const u = underProject(project);
  return sql
    .exec<{ n: number }>(
      "SELECT count(*) AS n FROM record_files f WHERE f.kind = 'decision' AND " +
        u.where +
        " AND " +
        OPEN_DECISION,
      ...u.args,
    )
    .one().n;
}

/**
 * Open issues in `project` and below that `assignees:` gives `login` (case aside, an "@" allowed),
 * `state:` not `closed`: newest first, at most `limit`.
 */
function selectAssigned(
  sql: SqlStorage,
  project: string,
  login: string,
  closed: string,
  limit: number,
): ListedRow[] {
  const u = underProject(project);
  return sql
    .exec<ListedRow & Record<string, SqlStorageValue>>(
      LISTED +
        " WHERE f.kind = 'issue' AND " +
        u.where +
        " AND COALESCE(f.state, '') != ? " +
        "AND EXISTS (SELECT 1 FROM json_each(f.front, '$.assignees') a WHERE lower(ltrim(a.value, '@')) = ?) " +
        "ORDER BY f.changed_at IS NULL, f.changed_at DESC, f.path LIMIT ?",
      ...u.args,
      closed,
      login.toLowerCase(),
      limit,
    )
    .toArray();
}

// ---- renames ----

/** An issue file moved from `oldPath` to `newPath` by the commit the pass applied (`sha`). */
function insertRename(
  sql: SqlStorage,
  oldPath: string,
  newPath: string,
  sha: string,
  at: number,
): void {
  sql
    .exec(
      "INSERT OR REPLACE INTO record_renames (old_path, new_path, sha, at) VALUES (?, ?, ?, ?) RETURNING old_path",
      oldPath,
      newPath,
      sha,
      at,
    )
    .toArray();
}

/** A file is at `path` again: a move from it no longer makes links to it stale. */
function deleteRenamesFrom(sql: SqlStorage, path: string): void {
  sql
    .exec(
      "DELETE FROM record_renames WHERE old_path = ? RETURNING old_path",
      path,
    )
    .toArray();
}

/** The issue files at `paths`, with what their schema reads their state from. One read. */
function selectIssueTitles(
  sql: SqlStorage,
  paths: readonly string[],
): {
  readonly path: string;
  readonly project: string;
  readonly title: string;
  readonly front: string;
}[] {
  return sql
    .exec<{ path: string; project: string; title: string; front: string }>(
      "SELECT path, project, title, front FROM record_files WHERE kind = 'issue' AND path IN (SELECT value FROM json_each(?))",
      JSON.stringify(paths),
    )
    .toArray();
}

/** The issue files on the default branch holding `numbers`, by number: what "Closes #n" closes. */
function selectNumberedIssues(
  sql: SqlStorage,
  numbers: readonly number[],
): {
  readonly number: number;
  readonly path: string;
  readonly project: string;
  readonly title: string;
}[] {
  return sql
    .exec<{ number: number; path: string; project: string; title: string }>(
      "SELECT n.number, f.path, f.project, f.title FROM issue_numbers n " +
        "JOIN record_files f ON f.path = n.path AND f.kind = 'issue' AND f.branch IS NULL " +
        "WHERE n.kind = 'file' AND n.number IN (SELECT value FROM json_each(?)) ORDER BY n.number",
      JSON.stringify(numbers),
    )
    .toArray();
}

/** An issue file as its number's issue reads it: its row, and what its comments and schema say. */
type NumberedRow = {
  readonly number: number;
  readonly path: string;
  readonly project: string;
  readonly branch: string | null;
  readonly title: string;
  readonly front: string;
  readonly body: string;
  readonly body_truncated: number;
  readonly oid: string | null;
  readonly added_at: number | null;
  readonly added_by: string | null;
  readonly changed_at: number | null;
  readonly changed_by: string | null;
  /** 1 when its state is its own project's schema's closed value. */
  readonly is_closed: number;
  readonly comment_count: number;
  /** When it last changed or was commented on (0: the index has no time for it). */
  readonly active_at: number;
};

/** Which numbered issue files a list asks for, names and not ids (front matter holds names). */
interface NumberedFilter {
  readonly state: "open" | "closed" | "all";
  readonly labels: readonly string[];
  /** A login, `none` or `*`; null for any. */
  readonly assignee: string | null;
  readonly author: Repo.AccountId | null;
  /** A login its text mentions; null for any. */
  readonly mentioned: string | null;
  readonly since: number | null;
  readonly sort: "created" | "updated" | "comments";
  readonly descending: boolean;
  /** The sort key and number of the page before's last item; null for the first page. */
  readonly after: { readonly key: number; readonly number: number } | null;
  readonly limit: number;
}

/** How a project's schema says an issue file is closed: the JSON path of its state key, its value. */
interface ClosedBy {
  readonly project: string;
  readonly path: string;
  readonly closed: string;
}

const NUMBERED_COMMENTS =
  "(SELECT COUNT(*) FROM record_files c WHERE c.issue = f.path AND c.kind = 'comment')";
const NUMBERED_ACTIVE =
  "MAX(COALESCE(f.changed_at, f.added_at, 0), COALESCE((SELECT MAX(c.added_at) FROM record_files c WHERE c.issue = f.path AND c.kind = 'comment'), 0))";
// Its schema's closed value, or GitHub's own `closed`, as the board's alias puts it in that column.
const NUMBERED_CLOSED =
  "(COALESCE(json_extract(f.front, s.state_path), '') = s.closed OR lower(COALESCE(json_extract(f.front, s.state_path), '')) = 'closed')";
/** Its argument: every ClosedBy, as JSON. */
const NUMBERED_FROM =
  " FROM (SELECT json_extract(value, '$.project') AS project, json_extract(value, '$.path') AS state_path, json_extract(value, '$.closed') AS closed FROM json_each(?)) s" +
  " JOIN record_files f ON f.kind = 'issue' AND f.project = s.project" +
  " JOIN issue_numbers n ON n.kind = 'file' AND n.path = f.path";
const NUMBERED =
  "SELECT n.number, f.path, f.project, f.branch, f.title, f.front, f.body, f.body_truncated, f.oid, f.added_at, f.added_by, f.changed_at, f.changed_by, " +
  NUMBERED_CLOSED +
  " AS is_closed, " +
  NUMBERED_COMMENTS +
  " AS comment_count, " +
  NUMBERED_ACTIVE +
  " AS active_at" +
  NUMBERED_FROM;

/** The projects that hold issue files. */
function selectIssueProjects(sql: SqlStorage): string[] {
  return sql
    .exec<{ project: string }>(
      "SELECT DISTINCT project FROM record_files WHERE kind = 'issue'",
    )
    .toArray()
    .map((r) => r.project);
}

/** The issue file at `path`, read by its project's schema (`by`); undefined when it has no number. */
function selectNumbered(
  sql: SqlStorage,
  by: ClosedBy,
  path: string,
): NumberedRow | undefined {
  return sql
    .exec<NumberedRow & Record<string, SqlStorageValue>>(
      NUMBERED + " WHERE f.path = ?",
      JSON.stringify([by]),
      path,
    )
    .toArray()[0];
}

/** What a filter matches, in its order, and the counts under it but for state. */
interface NumberedMatch {
  readonly key: string;
  /** From `WHERE` on, ending in `LIMIT ?`. */
  readonly rest: string;
  readonly values: readonly (string | number | null)[];
  readonly counts: Issues.Counts;
}

function matchNumbered(
  sql: SqlStorage,
  by: readonly ClosedBy[],
  q: NumberedFilter,
): NumberedMatch {
  let where = " WHERE 1 = 1" + FILTERED;
  const values: (string | number | null)[] = [
    JSON.stringify(by),
    ...filterArgs({ label: null, assignee: q.assignee, author: q.author }),
  ];
  for (const label of q.labels) {
    where +=
      " AND EXISTS (SELECT 1 FROM json_each(f.front, '$.labels') l WHERE lower(l.value) = lower(?))";
    values.push(label);
  }
  if (q.mentioned !== null) {
    // A login's characters have no meaning to GLOB; what follows it ends the name.
    where += " AND lower(f.body) || ' ' GLOB ?";
    values.push("*@" + q.mentioned.toLowerCase() + "[^a-z0-9/-]*");
  }
  if (q.since !== null) {
    where += " AND " + NUMBERED_ACTIVE + " >= ?";
    values.push(q.since);
  }
  const counts = sql
    .exec<{ open: number; closed: number }>(
      "SELECT COALESCE(SUM(NOT " +
        NUMBERED_CLOSED +
        "), 0) AS open, COALESCE(SUM(" +
        NUMBERED_CLOSED +
        "), 0) AS closed" +
        NUMBERED_FROM +
        where,
      ...values,
    )
    .one();
  if (q.state !== "all")
    where += " AND " + (q.state === "open" ? "NOT " : "") + NUMBERED_CLOSED;
  const key = {
    created: "n.number",
    updated: NUMBERED_ACTIVE,
    comments: NUMBERED_COMMENTS,
  }[q.sort];
  const [past, order] = q.descending ? ["<", "DESC"] : [">", "ASC"];
  if (q.after !== null) {
    where += ` AND (${key} ${past} ? OR (${key} = ? AND n.number ${past} ?))`;
    values.push(q.after.key, q.after.key, q.after.number);
  }
  return {
    key,
    rest: where + ` ORDER BY ${key} ${order}, n.number ${order} LIMIT ?`,
    values,
    counts: { open: counts.open, closed: counts.closed },
  };
}

/**
 * A page of the numbered issue files and their open and closed counts under the same filters but
 * state: keyset paging on (sort key, number), as issues-sql.ts pages the issues they're listed with.
 */
function selectNumberedPage(
  sql: SqlStorage,
  by: readonly ClosedBy[],
  q: NumberedFilter,
): { readonly rows: NumberedRow[]; readonly counts: Issues.Counts } {
  const { rest, values, counts } = matchNumbered(sql, by, q);
  return {
    rows: sql
      .exec<NumberedRow & Record<string, SqlStorageValue>>(
        NUMBERED + rest,
        ...values,
        q.limit,
      )
      .toArray(),
    counts,
  };
}

/** The first `limit` places in the same list: what its merge with the issues counts by. */
function selectNumberedPlaces(
  sql: SqlStorage,
  by: readonly ClosedBy[],
  q: NumberedFilter,
): { readonly key: number; readonly number: number }[] {
  const { key, rest, values } = matchNumbered(sql, by, q);
  return sql
    .exec<{ readonly key: number; readonly number: number }>(
      `SELECT ${key} AS key, n.number AS number` + NUMBERED_FROM + rest,
      ...values,
      q.limit,
    )
    .toArray();
}

/** The comment file an id names, while the index holds it. */
function selectCommentById(sql: SqlStorage, id: number): ListedRow | undefined {
  return sql
    .exec<ListedRow & Record<string, SqlStorageValue>>(
      LISTED + " WHERE c.id = ? AND f.kind = 'comment'",
      id,
    )
    .toArray()[0];
}

/** Where the file at `oldPath` moved to, one move on; undefined when no move is recorded. */
function selectRenamedTo(sql: SqlStorage, oldPath: string): string | undefined {
  return sql
    .exec<{ newPath: string }>(
      "SELECT new_path AS newPath FROM record_renames WHERE old_path = ?",
      oldPath,
    )
    .toArray()[0]?.newPath;
}

/**
 * Issue files whose parent is a path `newPath` was moved from: how many (at most `countMax`), and
 * the first `limit` by path. The paths it was moved from are at most `limit` too.
 */
function selectStaleChildren(
  sql: SqlStorage,
  newPath: string,
  limit: number,
  countMax: number,
): { readonly count: number; readonly paths: readonly string[] } {
  const olds = sql
    .exec<{ oldPath: string }>(
      "SELECT old_path AS oldPath FROM record_renames WHERE new_path = ? ORDER BY old_path LIMIT ?",
      newPath,
      limit,
    )
    .toArray()
    .map((r) => r.oldPath);
  if (olds.length === 0) return { count: 0, paths: [] };
  const list = JSON.stringify(olds);
  const count = sql
    .exec<{ n: number }>(
      "SELECT COUNT(*) AS n FROM (SELECT 1 FROM record_files WHERE kind = 'issue' AND parent IN " +
        "(SELECT value FROM json_each(?)) LIMIT ?)",
      list,
      countMax,
    )
    .one().n;
  const paths = sql
    .exec<{ path: string }>(
      "SELECT path FROM (SELECT path FROM record_files WHERE kind = 'issue' AND parent IN " +
        "(SELECT value FROM json_each(?)) LIMIT ?) ORDER BY path LIMIT ?",
      list,
      countMax,
      limit,
    )
    .toArray()
    .map((r) => r.path);
  return { count, paths };
}

/** Issue files whose parent is `parent`, by path, at most `limit`. */
function selectChildIssues(
  sql: SqlStorage,
  parent: string,
  limit: number,
): ListedRow[] {
  return sql
    .exec<ListedRow & Record<string, SqlStorageValue>>(
      LISTED +
        " WHERE f.parent = ? AND f.kind = 'issue' ORDER BY f.parent, f.path LIMIT ?",
      parent,
      limit,
    )
    .toArray();
}

/**
 * The issues below `root` at any depth (a cycle of parents ends where it meets a path already
 * walked), each with its front's `stateKey` and `dueKey` values: at most `limit`, by the walk.
 */
function selectSubtree(
  sql: SqlStorage,
  root: string,
  stateKey: string,
  dueKey: string,
  limit: number,
): {
  readonly path: string;
  readonly parent: string;
  readonly state: string | null;
  readonly due: string | null;
}[] {
  return sql
    .exec<{
      path: string;
      parent: string;
      state: string | null;
      due: string | null;
    }>(
      "WITH RECURSIVE sub(path) AS (" +
        "SELECT path FROM record_files WHERE parent = ?1 AND kind = 'issue' " +
        "UNION SELECT f.path FROM record_files f JOIN sub s ON f.parent = s.path WHERE f.kind = 'issue' " +
        "LIMIT ?2) " +
        // A list given as a value is no state or date: only text is taken.
        "SELECT r.path, r.parent, " +
        "CASE WHEN json_type(r.front, ?3) = 'text' THEN json_extract(r.front, ?3) END AS state, " +
        "CASE WHEN json_type(r.front, ?4) = 'text' THEN json_extract(r.front, ?4) END AS due " +
        "FROM sub JOIN record_files r ON r.path = sub.path WHERE r.path <> ?1",
      root,
      limit,
      '$."' + stateKey.replace(/"/g, "") + '"',
      '$."' + dueKey.replace(/"/g, "") + '"',
    )
    .toArray()
    .map((r) => ({
      ...r,
      state: typeof r.state === "string" ? r.state : null,
      due: typeof r.due === "string" ? r.due : null,
    }));
}

/**
 * The repository's comment files on numbered issue files, by id after `after`, changed at or after
 * `since`, at most `limit` from `offset`, each with its issue's number: the files' part of
 * `GET /issues/comments`. Walks record_comment_ids by its key.
 */
function selectCommentsById(
  sql: SqlStorage,
  after: number,
  since: number,
  limit: number,
  offset: number,
): (ListedRow & { readonly issue_number: number })[] {
  return sql
    .exec<
      ListedRow & { issue_number: number } & Record<string, SqlStorageValue>
    >(
      LISTED.replace(" FROM ", ", i.number AS issue_number FROM ") +
        " JOIN issue_numbers i ON i.kind = 'file' AND i.path = f.issue" +
        " WHERE f.kind = 'comment' AND c.id > ? AND COALESCE(f.changed_at, f.added_at, 0) >= ?" +
        " ORDER BY c.id LIMIT ? OFFSET ?",
      after,
      since,
      limit,
      offset,
    )
    .toArray();
}

/** A file's comments, oldest first (then by path), at most `limit` from `offset`. */
function selectComments(
  sql: SqlStorage,
  issue: string,
  limit: number,
  offset = 0,
): ListedRow[] {
  return sql
    .exec<ListedRow & Record<string, SqlStorageValue>>(
      LISTED +
        " WHERE f.issue = ? AND f.kind = 'comment' ORDER BY f.added_at NULLS LAST, f.path LIMIT ? OFFSET ?",
      issue,
      limit,
      offset,
    )
    .toArray();
}

/**
 * Who wrote `issue`'s comment files, as each file's first commit says (added_by, JSON), in that
 * text's order after `after`, at most `limit`: a page of notify's participants on an issue file.
 */
function selectCommentAuthors(
  sql: SqlStorage,
  issue: string,
  after: string,
  limit: number,
): string[] {
  return sql
    .exec<{ by: string }>(
      "SELECT DISTINCT added_by AS by FROM record_files WHERE issue = ? AND kind = 'comment' " +
        "AND added_by IS NOT NULL AND added_by > ? ORDER BY added_by LIMIT ?",
      issue,
      after,
      limit,
    )
    .toArray()
    .map((r) => r.by);
}

/** How many comment files the index holds on `issue` (record_files_issue's range). */
function countComments(sql: SqlStorage, issue: string): number {
  return sql
    .exec<{ n: number }>(
      "SELECT COUNT(*) AS n FROM record_files WHERE issue = ? AND kind = 'comment'",
      issue,
    )
    .one().n;
}

/** A comment file's id: given the first time its path is indexed, kept after. Two statements. */
/** A comment file's judged reach choices (stored JSON), set when githost wrote it. */
function setCommentReach(
  sql: SqlStorage,
  path: string,
  reach: string | null,
): void {
  sql.exec(
    "UPDATE record_comment_ids SET reach = ? WHERE path = ?",
    reach,
    path,
  );
}

function selectCommentReach(sql: SqlStorage, path: string): string | null {
  return (
    sql
      .exec<{ reach: string | null }>(
        "SELECT reach FROM record_comment_ids WHERE path = ?",
        path,
      )
      .toArray()[0]?.reach ?? null
  );
}

function commentId(sql: SqlStorage, path: string): number {
  sql.exec(
    "INSERT OR IGNORE INTO record_comment_ids (id, path) " +
      "SELECT MAX(COALESCE((SELECT MAX(id) FROM record_comment_ids), 0), ?) + 1, ?",
    Record_.COMMENT_ID_BASE,
    path,
  );
  return sql
    .exec<{ id: number }>(
      "SELECT id FROM record_comment_ids WHERE path = ?",
      path,
    )
    .one().id;
}

// ---- noted (read-your-writes) ----

/** Keep what `path`'s live row was before githost's own commit replaces it, once per pending pass. */
function noteWas(sql: SqlStorage, path: string): void {
  const row = selectFileRow(sql, "record_files", path);
  sql.exec(
    "INSERT OR IGNORE INTO record_noted (path, was) VALUES (?, ?)",
    path,
    row === undefined ? null : JSON.stringify(row),
  );
}

/** What a noted path's row was before githost wrote it: undefined when not noted, null when it had none. */
function selectNotedWas(
  sql: SqlStorage,
  path: string,
): FileRow | null | undefined {
  const r = sql
    .exec<{ was: string | null }>(
      "SELECT was FROM record_noted WHERE path = ?",
      path,
    )
    .toArray()[0];
  if (r === undefined) return undefined;
  return r.was === null ? null : (JSON.parse(r.was) as FileRow);
}

/**
 * A noted path's row as a diff behind githost's own write read it (null: absent there): what the
 * pass that reaches the write compares with, so the change the behind diff applied isn't told twice.
 */
function setNotedWas(sql: SqlStorage, path: string, was: FileRow | null): void {
  sql.exec(
    "UPDATE record_noted SET was = ? WHERE path = ?",
    was === null ? null : JSON.stringify(was),
    path,
  );
}

function clearNoted(sql: SqlStorage, paths: readonly string[] | "all"): void {
  if (paths === "all") sql.exec("DELETE FROM record_noted");
  else
    sql.exec(
      "DELETE FROM record_noted WHERE path IN (SELECT value FROM json_each(?))",
      JSON.stringify(paths),
    );
}

// ---- history ----

type HistoryRow = {
  readonly sha: string;
  readonly at: number;
  readonly author: string;
  readonly changed: string;
  readonly body: number;
  readonly comments: string;
  readonly created: number;
};

/** Add one entry (once per subject and commit), then keep the subject's last HISTORY_KEEP. */
function insertHistory(
  sql: SqlStorage,
  subject: string,
  e: Record_.HistoryEntry,
): void {
  sql.exec(
    "INSERT OR IGNORE INTO record_history (subject, sha, at, author, changed, body, comments, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    subject,
    e.sha,
    e.at,
    JSON.stringify(e.author),
    JSON.stringify(e.changed),
    e.body ? 1 : 0,
    JSON.stringify(e.comments),
    e.created ? 1 : 0,
  );
  sql.exec(
    "DELETE FROM record_history WHERE subject = ? AND seq NOT IN (SELECT seq FROM record_history WHERE subject = ? ORDER BY seq DESC LIMIT ?)",
    subject,
    subject,
    Record_.HISTORY_KEEP,
  );
}

/** A subject's history, oldest first. */
function selectHistory(
  sql: SqlStorage,
  subject: string,
): Record_.HistoryEntry[] {
  return sql
    .exec<HistoryRow & Record<string, SqlStorageValue>>(
      "SELECT sha, at, author, changed, body, comments, created FROM record_history WHERE subject = ? ORDER BY seq DESC LIMIT ?",
      subject,
      Record_.HISTORY_KEEP,
    )
    .toArray()
    .reverse()
    .map((r) => ({
      sha: r.sha,
      at: r.at,
      author: JSON.parse(r.author) as Record_.Who,
      changed: JSON.parse(r.changed) as Record_.HistoryEntry["changed"],
      body: r.body !== 0,
      comments: JSON.parse(r.comments) as string[],
      created: r.created !== 0,
    }));
}

// ---- the decision feed (record-feed.ts) ----

/** An open decision file as the feed reads it. */
type FeedRow = {
  readonly path: string;
  readonly project: string;
  readonly title: string;
  readonly front: string;
  readonly added_at: number | null;
  readonly changed_at: number | null;
  readonly added_by: string | null;
};

/** Mark decision `path` for the feed's next step. */
function markFeed(sql: SqlStorage, path: string): void {
  sql.exec("INSERT OR IGNORE INTO record_feed_pending (path) VALUES (?)", path);
}

/**
 * Mark every decision the feed knows of, or might: after a rebuild replaced the index whole, or the
 * index went (`files` false: only what was told, so it's withdrawn).
 */
function markFeedAll(sql: SqlStorage, files: boolean): void {
  sql.exec(
    "INSERT OR IGNORE INTO record_feed_pending (path) SELECT DISTINCT path FROM record_feed_told",
  );
  if (files)
    sql.exec(
      "INSERT OR IGNORE INTO record_feed_pending (path) SELECT path FROM record_files WHERE kind = 'decision'",
    );
}

/** The next pending paths, at most `limit`, in path order. */
function selectFeedPending(sql: SqlStorage, limit: number): string[] {
  return sql
    .exec<{ path: string }>(
      "SELECT path FROM record_feed_pending ORDER BY path LIMIT ?",
      limit,
    )
    .toArray()
    .map((r) => r.path);
}

function anyFeedPending(sql: SqlStorage): boolean {
  return (
    sql.exec("SELECT 1 FROM record_feed_pending LIMIT 1").toArray().length > 0
  );
}

function deleteFeedPending(sql: SqlStorage, path: string): void {
  sql.exec("DELETE FROM record_feed_pending WHERE path = ?", path);
}

/** The open decision files among `paths` (≤ the step's page). */
function selectFeedRows(sql: SqlStorage, paths: readonly string[]): FeedRow[] {
  return sql
    .exec<FeedRow & Record<string, SqlStorageValue>>(
      "SELECT f.path, f.project, f.title, f.front, f.added_at, f.changed_at, f.added_by " +
        "FROM record_files f WHERE f.kind = 'decision' AND " +
        OPEN_DECISION +
        " AND f.path IN (SELECT value FROM json_each(?))",
      JSON.stringify(paths),
    )
    .toArray();
}

/** What each account was last told of `path`. */
function selectTold(
  sql: SqlStorage,
  path: string,
): { readonly accountId: number; readonly card: string }[] {
  return sql
    .exec<{ accountId: number; card: string }>(
      "SELECT account_id AS accountId, card FROM record_feed_told WHERE path = ?",
      path,
    )
    .toArray();
}

function putTold(
  sql: SqlStorage,
  path: string,
  accountId: number,
  card: string,
): void {
  sql.exec(
    "INSERT INTO record_feed_told (path, account_id, card) VALUES (?, ?, ?) " +
      "ON CONFLICT (path, account_id) DO UPDATE SET card = excluded.card",
    path,
    accountId,
    card,
  );
}

function deleteTold(sql: SqlStorage, path: string, accountId: number): void {
  sql.exec(
    "DELETE FROM record_feed_told WHERE path = ? AND account_id = ?",
    path,
    accountId,
  );
}

export type {
  NumberedRow,
  NumberedFilter,
  ClosedBy,
  FileRow,
  FileInput,
  ListedRow,
  Table,
  StoredProject,
  MetaKey,
  FeedRow,
};

/** The schema files the index holds for a project (kind issue_schema), whether or not they read. */
function schemaFilesIn(sql: SqlStorage, project: string): string[] {
  return sql
    .exec<{ path: string }>(
      "SELECT path FROM record_files WHERE kind = 'issue_schema' AND project = ?",
      project,
    )
    .toArray()
    .map((r) => r.path);
}

/** Who assigned each of an issue file's assignees, where a diff pass recorded it. */
function selectAssignedBy(
  sql: SqlStorage,
  path: string,
): Map<string, Repo.AccountId> {
  return new Map(
    sql
      .exec<{ assignee: string; by: number }>(
        "SELECT assignee, assigned_by AS by FROM record_assigned WHERE path = ?",
        path,
      )
      .toArray()
      .map((r) => [r.assignee, r.by]),
  );
}

/**
 * `assignee` of `path` was assigned by `by`, whose act that was (a name assigned again replaces who
 * did it before).
 */
function putAssignedBy(
  sql: SqlStorage,
  path: string,
  assignee: string,
  by: {
    readonly accountId: Repo.AccountId;
    readonly act: Acts.Id;
  },
): void {
  sql.exec(
    "INSERT OR REPLACE INTO record_assigned (path, assignee, assigned_by, act) VALUES (?, ?, ?, ?)",
    path,
    assignee,
    by.accountId,
    by.act,
  );
}

/** Who assigned each of an issue file's assignees, and the act that did. */
function selectAssignedWith(
  sql: SqlStorage,
  path: string,
): {
  readonly assignee: string;
  readonly by: Repo.AccountId;
  readonly act: Acts.Id;
}[] {
  return sql
    .exec<{ assignee: string; by: number; act: number }>(
      "SELECT assignee, assigned_by AS by, act FROM record_assigned WHERE path = ?",
      path,
    )
    .toArray();
}

/** Forget who assigned whom `path` no longer names (all of them for a file deleted: `keep` empty). */
function keepAssignedBy(
  sql: SqlStorage,
  path: string,
  keep: readonly string[],
): void {
  sql.exec(
    "DELETE FROM record_assigned WHERE path = ? AND assignee NOT IN (SELECT value FROM json_each(?))",
    path,
    JSON.stringify(keep),
  );
}

/** An issue file moved: who assigned its assignees moves with it (replacing any rows at `to`). */
function moveAssignedBy(sql: SqlStorage, from: string, to: string): void {
  sql.exec("DELETE FROM record_assigned WHERE path = ?", to);
  sql.exec("UPDATE record_assigned SET path = ? WHERE path = ?", to, from);
}

/** After a finished rebuild: who-assigned rows for files no longer in the index. */
function pruneAssignedBy(sql: SqlStorage): void {
  sql.exec(
    "DELETE FROM record_assigned WHERE path NOT IN (SELECT path FROM record_files)",
  );
}

export {
  putWorkers,
  selectWorkers,
  selectIssueChanges,
  selectIssueTitles,
  selectNumberedIssues,
  selectIssueProjects,
  selectNumbered,
  selectNumberedPage,
  selectNumberedPlaces,
  selectCommentById,
  settleParents,
  countComments,
  selectCommentAuthors,
  selectAssignedBy,
  putAssignedBy,
  selectAssignedWith,
  keepAssignedBy,
  moveAssignedBy,
  pruneAssignedBy,
  markFeed,
  markFeedAll,
  selectFeedPending,
  anyFeedPending,
  deleteFeedPending,
  selectFeedRows,
  selectTold,
  putTold,
  deleteTold,
  schemaFilesIn,
  migrations,
  metaGet,
  metaSet,
  gen,
  bumpGen,
  selectSummary,
  hasRecord,
  putSummary,
  replaceProjects,
  selectProject,
  selectChildren,
  selectProjects,
  countBelow,
  selectActivityBelow,
  putFile,
  deleteFile,
  selectFileRow,
  clearNext,
  selectDecisionFronts,
  swapNext,
  clearFiles,
  pruneHistory,
  selectListed,
  selectFiles,
  countFiles,
  selectDecisions,
  countOpenDecisions,
  selectAssigned,
  selectChildIssues,
  insertRename,
  deleteRenamesFrom,
  selectRenamedTo,
  selectStaleChildren,
  selectSubtree,
  selectComments,
  selectCommentsById,
  selectRecentIssues,
  RECENT_ISSUES,
  commentId,
  setCommentReach,
  selectCommentReach,
  noteWas,
  setNotedWas,
  selectNotedWas,
  selectUnfound,
  fillAdded,
  fillChanged,
  clearNoted,
  insertHistory,
  selectHistory,
};
