// The subscriptions aspect's table: the repositories the principal watches, copied here by each
// Repo's stream (inbox/subscription-put and inbox/subscription-delete, stream-ops.ts).
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../../migrations/inbox-subscriptions/0001-subscriptions.sql";
import type { Migration } from "@githost/lib/migrate";
import type * as Inbox from "../inbox.ts";

const subscriptionsMigrations: readonly Migration[] = [
  {
    aspect: "subscriptions",
    version: 1,
    name: "subscriptions",
    sql: migration0001,
  },
];

function putSubscription(sql: SqlStorage, s: Inbox.Subscription): void {
  sql.exec(
    "INSERT INTO subscriptions (repo_id, at) VALUES (?, ?) ON CONFLICT (repo_id) DO UPDATE SET at = excluded.at",
    s.repoId,
    s.at,
  );
}

function deleteSubscription(sql: SqlStorage, repoId: number): void {
  sql.exec("DELETE FROM subscriptions WHERE repo_id = ?", repoId);
}

/** By repository id after `after`, at most `limit`. */
function listSubscriptions(
  sql: SqlStorage,
  after: number,
  limit: number,
  skip = 0,
): Inbox.Subscription[] {
  return sql
    .exec<{ repoId: number; at: number }>(
      "SELECT repo_id AS repoId, at FROM subscriptions WHERE repo_id > ? ORDER BY repo_id LIMIT ? OFFSET ?",
      after,
      limit,
      skip,
    )
    .toArray();
}

export {
  deleteSubscription as delete,
  listSubscriptions as list,
  putSubscription as put,
  subscriptionsMigrations as migrations,
};
