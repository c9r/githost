// The reviews aspect's table: the Tenant's repositories' issues and pull requests.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../../migrations/reviews/0001-reviews.sql";
import type { Migration } from "../../lib/migrate.ts";
import type * as Reviews from "./reviews.ts";

const reviewsMigrations: readonly Migration[] = [
  { aspect: "reviews", version: 1, name: "reviews", sql: migration0001 },
];

/** Write an entry unless a newer one is already here (deliveries may arrive late). */
function upsertReview(sql: SqlStorage, e: Reviews.Entry): void {
  sql
    .exec(
      "INSERT INTO reviews (repo_id, number, kind, state, title, author_id, involved, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (repo_id, number) DO UPDATE SET " +
        "kind = excluded.kind, state = excluded.state, title = excluded.title, " +
        "author_id = excluded.author_id, involved = excluded.involved, updated_at = excluded.updated_at " +
        "WHERE excluded.updated_at >= reviews.updated_at RETURNING number",
      e.repoId,
      e.number,
      e.kind,
      e.state,
      e.title,
      e.authorId,
      JSON.stringify(e.involved),
      e.updatedAt,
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

export {
  reviewsMigrations as migrations,
  upsertReview,
  removeReview,
  removeRepoReviews,
};
