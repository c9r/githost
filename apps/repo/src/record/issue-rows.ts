// Issue files' rows in `issues` (MECHANISMS.md §4, "Work kept as files is an issue like any other").
// The file owns what it says: its title, body, state, labels and assignees. Its row here is derived
// from it by the record pass that reads the push changing it (record-ops.ts applyIssues), and never
// written on its own, so lists, search, counts and the issue page read rows and never open files,
// and the two can't disagree. The row carries the file's path, its blob as of that pass and the
// commit that last changed it (`file`, Issues.File).
//
// Per file a pass writes: the row (1), its labels (≤ 2, plus one a label the repository doesn't
// have yet, which a push creates as GitHub's issue create does) and its assignees (≤ 2), after
// reading its numbered row (1), its history for who closed it (1) and its labels by name (≤ 1 a
// label). Names a file assigns that are no account here stay in `file.assignees` alone.
import type { SqlStorage } from "@cloudflare/workers-types";
import * as Acts from "../acts/acts.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import * as Issues from "../issues/issues.ts";
import type * as Repo from "../repo/repo.ts";
import * as RecordOps from "./record-ops.ts";
import * as RecordSql from "./record-sql.ts";
import type * as Record_ from "./record.ts";

/** Front matter's list of names, each once: `labels: bug` and `labels: [bug]` alike. */
function labelNames(front: Record_.Front): string[] {
  const v = front["labels"];
  const list = v === undefined ? [] : typeof v === "string" ? [v] : v;
  return [...new Set(list.map((l) => l.trim()).filter((l) => l !== ""))];
}

/** Why a file says it's closed (`state_reason`, GitHub's values); "completed" where it says none. */
function reasonOf(front: Record_.Front): Issues.StateReason {
  const v = front["state_reason"];
  const first: unknown = Array.isArray(v) ? v[0] : v;
  return first === "not_planned" || first === "duplicate" ? first : "completed";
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

/** Issue file `path` as a numbered row; undefined when it isn't one (any more). */
function numberedRow(
  sql: SqlStorage,
  path: string,
): RecordSql.NumberedRow | undefined {
  const project = RecordSql.selectFileRow(sql, "record_files", path)?.project;
  const [by] = project === undefined ? [] : closedBy(sql, [project]);
  return by === undefined ? undefined : RecordSql.selectNumbered(sql, by, path);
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
 * Rows as issues, each name a file assigns as `account` says (null or undefined: no account here,
 * so it stays in `file.assignees` alone). Reads only this object's tables.
 */
function valsOf(
  sql: SqlStorage,
  repoId: number,
  rows: readonly RecordSql.NumberedRow[],
  account: (name: string) => Repo.AccountId | null | undefined,
): Issues.Val[] {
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
  // Who closed it, and when: the last change its history has that set its state to its schema's
  // closed value (an issue file has no close of its own to read).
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
  return rows.map((r): Issues.Val => {
    const front = RecordSql.frontOf(r.front);
    const assignees = RecordOps.assigneesOf(front);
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
      repoId,
      number: r.number,
      title: r.title,
      body: withoutHeading(r.body),
      author: actorOf(author),
      isPull: false,
      authorRelation: "collaborator",
      state: closed ? "closed" : "open",
      stateReason: closed ? reasonOf(front) : null,
      locked: false,
      lockReason: null,
      labels: labelNames(front).map(
        (name) =>
          // The repository's label of that name; one it doesn't have yet is made by the pass (labelId 0 until then).
          IssuesSql.selectLabelByName(sql, repoId, name) ?? {
            repoId,
            labelId: 0,
            name,
            color: "ededed",
            description: null,
            isDefault: false,
          },
      ),
      assignees: [...new Set(assignees.flatMap((n) => account(n) ?? []))],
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
        ...(r.changed_sha === null ? {} : { commit: r.changed_sha }),
      },
    };
  });
}

/** Take away the row of whatever issue file held `path`, with its labels and assignees. */
function remove(sql: SqlStorage, path: string): void {
  for (const table of ["issue_labels", "issue_assignees"])
    sql
      .exec(
        `DELETE FROM ${table} WHERE number IN (SELECT number FROM issues WHERE path = ?) RETURNING number`,
        path,
      )
      .toArray();
  sql
    .exec("DELETE FROM issues WHERE path = ? RETURNING number", path)
    .toArray();
}

/**
 * Write one issue file's row as `v` says, its labels and assignees with it. `keepAssignees`: a name it
 * assigns wasn't looked up (a write's note, before the pass), so the row's assignees stay as they are.
 */
function write(
  sql: SqlStorage,
  v: Issues.Val,
  now: number,
  keepAssignees: boolean,
): void {
  const file = v.file;
  if (file === undefined) return;
  // A path is one issue's: a row another number left there (a file deleted and brought back) goes.
  sql
    .exec(
      "DELETE FROM issues WHERE path = ? AND number <> ? RETURNING number",
      file.path,
      v.number,
    )
    .toArray();
  sql
    .exec(
      "INSERT INTO issues (number, is_pull, title, body, author_id, author_owner_id, author_relation, state, " +
        "state_reason, created_at, updated_at, closed_at, closed_by_id, closed_by_owner_id, comments, path, file_oid, file) " +
        "VALUES (?1, 0, ?2, ?3, ?4, ?5, 'collaborator', ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16) " +
        "ON CONFLICT (number) DO UPDATE SET title = ?2, body = ?3, author_id = ?4, author_owner_id = ?5, state = ?6, " +
        "state_reason = ?7, created_at = ?8, updated_at = ?9, closed_at = ?10, closed_by_id = ?11, closed_by_owner_id = ?12, " +
        "comments = ?13, path = ?14, file_oid = ?15, file = ?16, version = version + 1 RETURNING number",
      v.number,
      v.title,
      v.body,
      v.author.accountId,
      v.author.ownerId,
      v.state,
      v.stateReason,
      v.createdAt,
      v.updatedAt,
      v.closedAt,
      v.closedBy?.accountId ?? null,
      v.closedBy?.ownerId ?? null,
      v.comments,
      file.path,
      v.version,
      JSON.stringify(file),
    )
    .toArray();
  const labels = v.labels.map((l) =>
    l.labelId !== 0
      ? l.labelId
      : IssuesSql.insertLabel(
          sql,
          v.repoId,
          { name: l.name, color: l.color, description: null },
          now,
        ).labelId,
  );
  sql
    .exec(
      "DELETE FROM issue_labels WHERE number = ? AND label_id NOT IN (SELECT value FROM json_each(?)) RETURNING number",
      v.number,
      JSON.stringify(labels),
    )
    .toArray();
  sql
    .exec(
      "INSERT OR IGNORE INTO issue_labels (number, label_id) SELECT ?, value FROM json_each(?) RETURNING number",
      v.number,
      JSON.stringify(labels),
    )
    .toArray();
  if (!keepAssignees)
    sql
      .exec(
        "DELETE FROM issue_assignees WHERE number = ? AND account_id NOT IN (SELECT value FROM json_each(?)) RETURNING number",
        v.number,
        JSON.stringify(v.assignees),
      )
      .toArray();
  sql
    .exec(
      "INSERT OR IGNORE INTO issue_assignees (number, account_id, act) SELECT ?, value, ? FROM json_each(?) RETURNING number",
      v.number,
      Acts.NOBODY,
      JSON.stringify(v.assignees),
    )
    .toArray();
}

/**
 * The rows of issue files `paths` as the record now has them: written where the path is a numbered
 * issue file, taken away where it isn't (deleted, moved off, or no longer an issue). `account` says
 * whose a name is: null for no account here, undefined for a name not looked up.
 */
function derive(
  sql: SqlStorage,
  repoId: number,
  paths: Iterable<string>,
  account: (name: string) => Repo.AccountId | null | undefined,
  now: number,
): void {
  for (const path of new Set(paths)) {
    const numbered =
      IssuesSql.selectFileNumber(sql, path) === undefined
        ? undefined
        : numberedRow(sql, path);
    const [v] =
      numbered === undefined ? [] : valsOf(sql, repoId, [numbered], account);
    if (v === undefined || numbered === undefined) remove(sql, path);
    else
      write(
        sql,
        v,
        now,
        RecordOps.assigneesOf(RecordSql.frontOf(numbered.front)).some(
          (n) => account(n) === undefined,
        ),
      );
  }
}

/** Every issue file's row, and none for a path no issue file holds: after a rebuild, or the first time. */
function deriveAll(
  sql: SqlStorage,
  repoId: number,
  account: (name: string) => Repo.AccountId | null | undefined,
  now: number,
): void {
  const paths = sql
    .exec<{ path: string }>(
      "SELECT path FROM record_files WHERE kind = 'issue' UNION SELECT path FROM issues WHERE path IS NOT NULL",
    )
    .toArray()
    .map((r) => r.path);
  derive(sql, repoId, paths, account, now);
  RecordSql.metaSet(sql, DERIVED, "1");
}

/** Every issue file's row taken away: the index was cleared (no default branch to read). */
function clear(sql: SqlStorage): void {
  for (const table of ["issue_labels", "issue_assignees"])
    sql
      .exec(
        `DELETE FROM ${table} WHERE number IN (SELECT number FROM issues WHERE path IS NOT NULL) RETURNING number`,
      )
      .toArray();
  sql
    .exec("DELETE FROM issues WHERE path IS NOT NULL RETURNING number")
    .toArray();
  RecordSql.metaSet(sql, DERIVED, undefined);
}

/** The index's meta key saying every issue file's row has been derived once. */
const DERIVED = "issue_rows";

/** Whether the rows were derived once from this index (deriveAll since it was built or cleared). */
const derivedOnce = (sql: SqlStorage): boolean =>
  RecordSql.metaGet(sql, DERIVED) !== undefined;

/** The names every issue file assigns, for the people lookup before deriveAll. */
function assignedNames(sql: SqlStorage): string[] {
  const names = new Set<string>();
  for (const r of sql
    .exec<{ front: string }>(
      "SELECT front FROM record_files WHERE kind = 'issue' UNION ALL SELECT front FROM record_files_next WHERE kind = 'issue'",
    )
    .toArray())
    for (const n of RecordOps.assigneesOf(RecordSql.frontOf(r.front)))
      names.add(n);
  return [...names];
}

export {
  actorOf,
  assignedNames,
  clear,
  closedBy,
  creditOf,
  derive,
  deriveAll,
  derivedOnce,
  labelNames,
  numberedRow,
  reasonOf,
  valsOf,
  whoOf,
  withoutHeading,
};
