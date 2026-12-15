// The feed aspect's table: the Tenant's repositories' events, as ingest writes them.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../../migrations/feed/0001-feed.sql";
import type { Migration } from "@githost/lib/migrate";
import type * as Ingest from "../ingest/ingest.ts";

const feedMigrations: readonly Migration[] = [
  { aspect: "feed", version: 1, name: "feed", sql: migration0001 },
];

function insertEvent(sql: SqlStorage, e: Ingest.FeedEvent): number {
  return sql
    .exec<{ readonly seq: number }>(
      "INSERT INTO feed_events (at, repo_id, actor_id, kind, payload, involved) " +
        "VALUES (?, ?, ?, ?, ?, ?) RETURNING seq",
      e.at,
      e.repoId,
      e.actorId,
      e.kind,
      JSON.stringify(e.payload),
      JSON.stringify(e.involved),
    )
    .one().seq;
}

/** A removed repository's events go with it. */
function removeRepoEvents(sql: SqlStorage, repoId: number): number {
  return sql
    .exec("DELETE FROM feed_events WHERE repo_id = ? RETURNING seq", repoId)
    .toArray().length;
}

export { feedMigrations as migrations, insertEvent, removeRepoEvents };
