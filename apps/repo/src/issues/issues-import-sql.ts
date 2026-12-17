// The import's tables (migrations/issues/0017-imports.sql) and its writes to the issues aspect's own:
// an issue, its comments and assignees written as they were, with no subscription, notification or
// event beyond the timeline's, since an import says what happened and asks nobody to act.
import * as Acts from "../acts/acts.ts";
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Repo from "../repo/repo.ts";
import type * as Issues from "./issues.ts";
import * as IssuesSql from "./issues-sql.ts";

/** How a part was credited: its verified pusher is its author (`push`), or nobody (`ghost`). */
type ImportCredit = "push" | "mapped" | "placeholder" | "ghost";

/** The number the path holds, of either kind: an issue file's, or an issue imported from it. */
function selectPathNumber(
  sql: SqlStorage,
  path: string,
): { readonly number: number; readonly kind: Issues.NumberKind } | undefined {
  return sql
    .exec<{ number: number; kind: Issues.NumberKind }>(
      "SELECT number, kind FROM issue_numbers WHERE path = ?",
      path,
    )
    .toArray()[0];
}

/** The file's number made an issue's, its path kept so the record never numbers it again. */
function claimNumber(sql: SqlStorage, number: number): void {
  sql
    .exec(
      "UPDATE issue_numbers SET kind = 'issue' WHERE number = ? AND kind = 'file' RETURNING number",
      number,
    )
    .toArray();
}

/** A number for a file that held none: the sequence's next, with the file's path. */
function allocateImported(sql: SqlStorage, path: string, at: number): number {
  return sql
    .exec<{ number: number }>(
      "INSERT INTO issue_numbers (kind, path, at) VALUES ('issue', ?, ?) RETURNING number",
      path,
      at,
    )
    .one().number;
}

/** What an imported issue's row holds. */
interface ImportedIssue {
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly author: Repo.Actor;
  readonly relation: Issues.AuthorRelation;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly closed: {
    readonly at: number;
    readonly by: Repo.Actor | null;
  } | null;
}

function insertIssue(sql: SqlStorage, i: ImportedIssue): void {
  sql
    .exec(
      "INSERT INTO issues (number, is_pull, title, body, author_id, author_owner_id, author_relation, " +
        "state, state_reason, created_at, updated_at, closed_at, closed_by_id, closed_by_owner_id) " +
        "VALUES (?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING number",
      i.number,
      i.title,
      i.body,
      i.author.accountId,
      i.author.ownerId,
      i.relation,
      i.closed === null ? "open" : "closed",
      i.closed === null ? null : "completed",
      i.createdAt,
      i.updatedAt,
      i.closed?.at ?? null,
      i.closed?.by?.accountId ?? null,
      i.closed?.by?.ownerId ?? null,
    )
    .toArray();
}

/** A comment as it was written; its id. */
function insertComment(
  sql: SqlStorage,
  number: number,
  author: Repo.Actor,
  relation: Issues.AuthorRelation,
  body: string,
  at: number,
): number {
  return sql
    .exec<{ id: number }>(
      "INSERT INTO issue_comments (number, author_id, author_owner_id, author_relation, body, created_at) " +
        "VALUES (?, ?, ?, ?, ?, ?) RETURNING comment_id AS id",
      number,
      author.accountId,
      author.ownerId,
      relation,
      body,
      at,
    )
    .one().id;
}

/** An assignee as the file names one now: history only, so nobody is subscribed or told. */
function insertAssignee(
  sql: SqlStorage,
  number: number,
  accountId: Repo.AccountId,
): void {
  sql
    .exec(
      "INSERT OR IGNORE INTO issue_assignees (number, account_id, act) VALUES (?, ?, ?) RETURNING number",
      number,
      accountId,
      Acts.NOBODY,
    )
    .toArray();
}

/** The next place among `parent`'s sub-issues. */
function nextSubPosition(sql: SqlStorage, parent: number): number {
  return (
    (sql
      .exec<{ last: number | null }>(
        "SELECT MAX(sub_position) AS last FROM issues WHERE parent = ?",
        parent,
      )
      .one().last ?? 0) + 1
  );
}

/** The issue file `number` came from, who imported it and when. */
function insertImport(
  sql: SqlStorage,
  number: number,
  path: string,
  by: Repo.AccountId,
  at: number,
  tip: string,
): void {
  sql
    .exec(
      "INSERT INTO issue_imports (number, path, by_id, at, tip) VALUES (?, ?, ?, ?, ?) RETURNING number",
      number,
      path,
      by,
      at,
      tip,
    )
    .toArray();
}

/** How one part was credited: the commit, the identity it names as written, and the credit. */
function insertCredit(
  sql: SqlStorage,
  part: string,
  number: number,
  c: {
    readonly sha: string | null;
    readonly source: string;
    readonly credit: ImportCredit;
    readonly mappedIn: string | null;
  },
): void {
  sql
    .exec(
      "INSERT OR REPLACE INTO issue_import_credits (part, number, sha, source, credit, mapped_in) VALUES (?, ?, ?, ?, ?, ?) RETURNING part",
      part,
      number,
      c.sha,
      c.source,
      c.credit,
      c.mappedIn,
    )
    .toArray();
}

/** An imported issue's parts, as credited. */
function selectCredits(
  sql: SqlStorage,
  number: number,
): {
  readonly part: string;
  readonly sha: string | null;
  readonly source: string;
  readonly credit: ImportCredit;
}[] {
  return sql
    .exec<{
      part: string;
      sha: string | null;
      source: string;
      credit: ImportCredit;
    }>(
      "SELECT part, sha, source, credit FROM issue_import_credits WHERE number = ? ORDER BY part",
      number,
    )
    .toArray();
}

/** An import's walk: where it stands. */
interface ImportWalk {
  readonly number: number;
  readonly walked: string | null;
  readonly done: boolean;
  readonly peeled: readonly string[];
  /** When the import made the issue. */
  readonly at: number;
  /** The commit it pinned: the walk reads history from it. Null for an import made before 0020. */
  readonly tip: string | null;
}

function selectWalk(sql: SqlStorage, path: string): ImportWalk | undefined {
  const r = sql
    .exec<{
      number: number;
      walked: string | null;
      done: number;
      peeled: string;
      at: number;
      tip: string | null;
    }>(
      "SELECT number, walked, done, peeled, at, tip FROM issue_imports WHERE path = ?",
      path,
    )
    .toArray()[0];
  if (r === undefined) return undefined;
  const peeled: unknown = JSON.parse(r.peeled);
  return {
    number: r.number,
    walked: r.walked,
    done: r.done !== 0,
    at: r.at,
    tip: r.tip,
    peeled: Array.isArray(peeled)
      ? peeled.filter((x): x is string => typeof x === "string")
      : [],
  };
}

/** The walk moved on to `walked` (and done, at the end), with the blocks peeled so far. */
function updateWalk(
  sql: SqlStorage,
  number: number,
  walked: string | null,
  done: boolean,
  peeled: readonly string[],
): void {
  sql
    .exec(
      "UPDATE issue_imports SET walked = ?, done = ?, peeled = ? WHERE number = ? RETURNING number",
      walked,
      done ? 1 : 0,
      JSON.stringify(peeled),
      number,
    )
    .toArray();
}

/**
 * A version the walk kept, exempt from the restore window's sweep (its `kept_until` never comes): the
 * text before another's change is the record of who wrote what, so it lasts as the issue does. Only
 * imported body changes, a bounded few per imported file.
 */
function keepForGood(sql: SqlStorage, thingId: string, version: number): void {
  sql
    .exec(
      "UPDATE issues_versions SET kept_until = ? WHERE thing_id = ? AND version = ? RETURNING version",
      IssuesSql.KEPT_FOR_GOOD,
      thingId,
      version,
    )
    .toArray();
}

/** The issue's body, as the walk moves it. */
function updateBody(
  sql: SqlStorage,
  number: number,
  body: string,
  at: number,
): void {
  sql
    .exec(
      "UPDATE issues SET body = ?, updated_at = MAX(updated_at, ?), version = version + 1 WHERE number = ? RETURNING number",
      body,
      at,
      number,
    )
    .toArray();
}

export type { ImportCredit as Credit, ImportedIssue, ImportWalk as Walk };
export {
  allocateImported,
  claimNumber,
  insertAssignee,
  insertComment,
  insertCredit,
  insertImport,
  keepForGood,
  insertIssue,
  nextSubPosition,
  selectCredits,
  selectPathNumber,
  selectWalk,
  updateBody,
  updateWalk,
};
