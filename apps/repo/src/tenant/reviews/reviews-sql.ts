// The reviews aspect's table: the Tenant's repositories' issues and pull requests.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../../migrations/reviews/0001-reviews.sql";
import migration0002 from "../../../migrations/reviews/0002-details.sql";
import migration0003 from "../../../migrations/reviews/0003-search.sql";
import migration0004 from "../../../migrations/reviews/0004-text.sql";
import type { Migration } from "@githost/lib/migrate";
import type * as ReachSql from "../reach/reach-sql.ts";
import type * as Reviews from "./reviews.ts";

const reviewsMigrations: readonly Migration[] = [
  { aspect: "reviews", version: 1, name: "reviews", sql: migration0001 },
  { aspect: "reviews", version: 2, name: "details", sql: migration0002 },
  { aspect: "reviews", version: 3, name: "search", sql: migration0003 },
  { aspect: "reviews", version: 4, name: "text", sql: migration0004 },
];

/**
 * Write an entry unless a newer one is already here (deliveries may arrive late), and index its
 * title and `text` (its body and comments) for search.
 */
function upsertReview(sql: SqlStorage, e: Reviews.Entry, text: string): void {
  const row = sql
    .exec<{ readonly rowid: number }>(
      "INSERT INTO reviews (repo_id, number, kind, state, title, author_id, involved, updated_at, comments, pull) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (repo_id, number) DO UPDATE SET " +
        "kind = excluded.kind, state = excluded.state, title = excluded.title, " +
        "author_id = excluded.author_id, involved = excluded.involved, updated_at = excluded.updated_at, " +
        "comments = excluded.comments, pull = excluded.pull " +
        "WHERE excluded.updated_at >= reviews.updated_at RETURNING rowid",
      e.repoId,
      e.number,
      e.kind,
      e.state,
      e.title,
      e.authorId,
      JSON.stringify(e.involved),
      e.updatedAt,
      e.comments,
      e.pull === null ? null : JSON.stringify(e.pull),
    )
    .toArray()[0]?.rowid;
  // The index entry follows the row it indexes (an older delivery wrote nothing).
  if (row === undefined) return;
  sql.exec("DELETE FROM reviews_fts WHERE rowid = ?", row);
  sql.exec(
    "INSERT INTO reviews_fts (rowid, title, text) VALUES (?, ?, ?)",
    row,
    e.title,
    text,
  );
}

function removeReview(sql: SqlStorage, repoId: number, number: number): void {
  // The index entry first: its subquery reads the row about to go.
  sql.exec(
    "DELETE FROM reviews_fts WHERE rowid IN (SELECT rowid FROM reviews WHERE repo_id = ? AND number = ?)",
    repoId,
    number,
  );
  sql
    .exec(
      "DELETE FROM reviews WHERE repo_id = ? AND number = ? RETURNING number",
      repoId,
      number,
    )
    .toArray();
}

function removeRepoReviews(sql: SqlStorage, repoId: number): void {
  sql.exec(
    "DELETE FROM reviews_fts WHERE rowid IN (SELECT rowid FROM reviews WHERE repo_id = ?)",
    repoId,
  );
  sql
    .exec("DELETE FROM reviews WHERE repo_id = ? RETURNING number", repoId)
    .toArray();
}

/** A review row with the reader's rank on its repository. */
type ReviewRow = {
  readonly repoId: number;
  readonly number: number;
  readonly kind: Reviews.Entry["kind"];
  readonly state: Reviews.Entry["state"];
  readonly title: string;
  readonly authorId: number;
  readonly involved: string;
  readonly updatedAt: number;
  readonly comments: number;
  readonly pull: string | null;
  readonly rank: number;
};

/** Where a page resumes: below the last row's (updatedAt, repoId, number). */
interface ReviewKeyset {
  readonly updatedAt: number;
  readonly repoId: number;
  readonly number: number;
}

/** A page of reviews, newest update first, filtered in SQL, each with the reader's rank. */
function reviewsPage(
  sql: SqlStorage,
  q: {
    readonly state: Reviews.Query["state"];
    readonly repoId: number | null;
    readonly kind: Reviews.Entry["kind"] | null;
    readonly authorId: number | null;
    readonly involvedId: number | null;
    /** Words every title must hold (matchOf's), or null: no search. */
    readonly match: string | null;
    readonly after: ReviewKeyset | null;
    readonly rank: ReachSql.RankSql;
    readonly limit: number;
  },
): ReviewRow[] {
  const where: string[] = [];
  const args: (number | string)[] = [];
  if (q.match !== null) {
    where.push(
      "v.rowid IN (SELECT rowid FROM reviews_fts WHERE reviews_fts MATCH ?)",
    );
    args.push(q.match);
  }
  if (q.state === "open") where.push("v.state = 'open'");
  if (q.state === "closed") where.push("v.state IN ('closed', 'merged')");
  if (q.repoId !== null) {
    where.push("v.repo_id = ?");
    args.push(q.repoId);
  }
  if (q.kind === "issue") where.push("v.kind = 'issue'");
  if (q.kind === "pull") where.push("v.kind = 'pull'");
  if (q.authorId !== null) {
    where.push("v.author_id = ?");
    args.push(q.authorId);
  }
  if (q.involvedId !== null) {
    where.push("EXISTS (SELECT 1 FROM json_each(v.involved) WHERE value = ?)");
    args.push(q.involvedId);
  }
  if (q.after !== null) {
    where.push("(v.updated_at, v.repo_id, v.number) < (?, ?, ?)");
    args.push(q.after.updatedAt, q.after.repoId, q.after.number);
  }
  return sql
    .exec<ReviewRow>(
      "SELECT v.repo_id AS repoId, v.number, v.kind, v.state, v.title, v.author_id AS authorId, " +
        "v.involved, v.updated_at AS updatedAt, v.comments, v.pull, COALESCE((SELECT " +
        q.rank.sql +
        " FROM repos AS r WHERE r.repo_id = v.repo_id), 0) AS rank FROM reviews AS v" +
        (where.length === 0 ? "" : " WHERE " + where.join(" AND ")) +
        " ORDER BY v.updated_at DESC, v.repo_id DESC, v.number DESC LIMIT ?",
      ...q.rank.args,
      ...args,
      q.limit,
    )
    .toArray();
}

/**
 * A search's words for MATCH, each quoted so FTS5's syntax in them is only text (at most
 * MAX_WORDS); null when there are none, so the list doesn't search.
 */
function matchOf(q: string): string | null {
  const words = q
    .split(/\s+/)
    .filter((w) => w !== "")
    .slice(0, MAX_WORDS)
    .map((w) => '"' + w.replace(/"/g, '""') + '"');
  return words.length === 0 ? null : words.join(" ");
}

const MAX_WORDS = 16;

/** Prune closed and merged entries last updated before `cutoff`, at most `limit`. How many went. */
function pruneClosed(sql: SqlStorage, cutoff: number, limit: number): number {
  // The same rows both times (ordered to the rowid), the index entries first.
  const chosen =
    "SELECT rowid FROM reviews WHERE updated_at < ? AND state IN ('closed', 'merged') " +
    "ORDER BY updated_at, rowid LIMIT ?";
  sql.exec(
    "DELETE FROM reviews_fts WHERE rowid IN (" + chosen + ")",
    cutoff,
    limit,
  );
  return sql
    .exec(
      "DELETE FROM reviews WHERE rowid IN (" + chosen + ") RETURNING number",
      cutoff,
      limit,
    )
    .toArray().length;
}

/** Whether any closed or merged entry is held. */
function anyClosed(sql: SqlStorage): boolean {
  return (
    sql
      .exec("SELECT 1 FROM reviews WHERE state IN ('closed', 'merged') LIMIT 1")
      .toArray().length > 0
  );
}

export type { ReviewKeyset, ReviewRow };
export {
  reviewsMigrations as migrations,
  anyClosed,
  matchOf,
  pruneClosed,
  reviewsPage,
  upsertReview,
  removeReview,
  removeRepoReviews,
};
