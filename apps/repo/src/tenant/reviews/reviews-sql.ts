// The reviews aspect's table: the Tenant's repositories' issues and pull requests.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../../migrations/reviews/0001-reviews.sql";
import migration0002 from "../../../migrations/reviews/0002-details.sql";
import type { Migration } from "@githost/lib/migrate";
import type * as ReachSql from "../reach/reach-sql.ts";
import type * as Reviews from "./reviews.ts";

const reviewsMigrations: readonly Migration[] = [
  { aspect: "reviews", version: 1, name: "reviews", sql: migration0001 },
  { aspect: "reviews", version: 2, name: "details", sql: migration0002 },
];

/** Write an entry unless a newer one is already here (deliveries may arrive late). */
function upsertReview(sql: SqlStorage, e: Reviews.Entry): void {
  sql
    .exec(
      "INSERT INTO reviews (repo_id, number, kind, state, title, author_id, involved, updated_at, comments, pull) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (repo_id, number) DO UPDATE SET " +
        "kind = excluded.kind, state = excluded.state, title = excluded.title, " +
        "author_id = excluded.author_id, involved = excluded.involved, updated_at = excluded.updated_at, " +
        "comments = excluded.comments, pull = excluded.pull " +
        "WHERE excluded.updated_at >= reviews.updated_at RETURNING number",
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
    .toArray();
}

function removeReview(sql: SqlStorage, repoId: number, number: number): void {
  sql
    .exec(
      "DELETE FROM reviews WHERE repo_id = ? AND number = ? RETURNING number",
      repoId,
      number,
    )
    .toArray();
}

function removeRepoReviews(sql: SqlStorage, repoId: number): void {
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
    readonly after: ReviewKeyset | null;
    readonly rank: ReachSql.RankSql;
    readonly limit: number;
  },
): ReviewRow[] {
  const where: string[] = [];
  const args: number[] = [];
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

/** Prune closed and merged entries last updated before `cutoff`, at most `limit`. How many went. */
function pruneClosed(sql: SqlStorage, cutoff: number, limit: number): number {
  return sql
    .exec(
      "DELETE FROM reviews WHERE rowid IN (SELECT rowid FROM reviews " +
        "WHERE updated_at < ? AND state IN ('closed', 'merged') ORDER BY updated_at LIMIT ?) RETURNING number",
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
  pruneClosed,
  reviewsPage,
  upsertReview,
  removeReview,
  removeRepoReviews,
};
