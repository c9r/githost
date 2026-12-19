// The subscriptions aspect's table (migrations/repo-subscriptions).
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../migrations/repo-subscriptions/0001-repo-subscriptions.sql";
import type { Migration } from "@githost/lib/migrate";
import type * as Subscriptions from "./subscriptions.ts";

const subscriptionsMigrations: readonly Migration[] = [
  {
    aspect: "repo-subscriptions",
    version: 1,
    name: "repo-subscriptions",
    sql: migration0001,
  },
];

/** Since when the account watches; undefined: it doesn't. */
function selectSubscribedAt(
  sql: SqlStorage,
  accountId: number,
): number | undefined {
  return sql
    .exec<{ at: number }>(
      "SELECT at FROM repo_subscriptions WHERE account_id = ?",
      accountId,
    )
    .toArray()[0]?.at;
}

/** Watch; one already watching keeps when it began. */
function insertSubscriber(
  sql: SqlStorage,
  accountId: number,
  now: number,
): void {
  sql.exec(
    "INSERT OR IGNORE INTO repo_subscriptions (account_id, at) VALUES (?, ?)",
    accountId,
    now,
  );
}

/**
 * Stop watching, unless the watch began after `at` (a late delete leaves one begun since): whether
 * it stopped. Safe to repeat.
 */
function deleteSubscriber(
  sql: SqlStorage,
  accountId: number,
  at: number,
): boolean {
  return (
    sql
      .exec(
        "DELETE FROM repo_subscriptions WHERE account_id = ? AND at <= ? RETURNING account_id",
        accountId,
        at,
      )
      .toArray().length > 0
  );
}

/** Watchers by account after `after`, at most `limit`. */
function selectSubscribers(
  sql: SqlStorage,
  after: number,
  limit: number,
  skip = 0,
): Subscriptions.Subscriber[] {
  return sql
    .exec<{ accountId: number; at: number }>(
      "SELECT account_id AS accountId, at FROM repo_subscriptions WHERE account_id > ? " +
        "ORDER BY account_id LIMIT ? OFFSET ?",
      after,
      limit,
      skip,
    )
    .toArray();
}

export {
  deleteSubscriber as delete,
  insertSubscriber as insert,
  selectSubscribedAt as selectAt,
  selectSubscribers as page,
  subscriptionsMigrations as migrations,
};
