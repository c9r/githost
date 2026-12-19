// The waiting aspect's table: whom an agent mentioned and hasn't heard from (mention_asked). Only this
// module writes it. Its other reads are of the review index, through an index this aspect adds to it
// (so its migrations apply after the reviews aspect's), and the timeline.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../../migrations/waiting/0001-mention-asked.sql";
import migration0002 from "../../../migrations/waiting/0002-author-open.sql";

const waitingMigrations: readonly Migration[] = [
  { aspect: "waiting", version: 1, name: "mention-asked", sql: migration0001 },
  { aspect: "waiting", version: 2, name: "author-open", sql: migration0002 },
];

/** An agent mentioned `ids` on an issue or pull request: each again from `at`. */
function ask(
  sql: SqlStorage,
  askerId: number,
  on: { readonly repoId: number; readonly number: number },
  ids: readonly number[],
  at: number,
): void {
  sql.exec(
    "INSERT INTO mention_asked (asker_id, repo_id, number, account_id, at) " +
      "SELECT ?, ?, ?, value, ? FROM json_each(?) WHERE true " +
      "ON CONFLICT DO UPDATE SET at = excluded.at",
    askerId,
    on.repoId,
    on.number,
    at,
    JSON.stringify(ids),
  );
}

/** `accountId` wrote there: whoever had mentioned it has its answer. */
function answered(
  sql: SqlStorage,
  repoId: number,
  number: number,
  accountId: number,
): void {
  sql.exec(
    "DELETE FROM mention_asked WHERE repo_id = ? AND number = ? AND account_id = ?",
    repoId,
    number,
    accountId,
  );
}

/** Closed, or gone: nobody is waited for there. With no number, the whole repository. */
function drop(sql: SqlStorage, repoId: number, number: number | null): void {
  sql.exec(
    "DELETE FROM mention_asked WHERE repo_id = ?" +
      (number === null ? "" : " AND number = ?"),
    repoId,
    ...(number === null ? [] : [number]),
  );
}

/** Whom the agent mentioned since `since` and who haven't written there: at most `limit` of them. */
function selectAsked(
  sql: SqlStorage,
  askerId: number,
  since: number,
  limit: number,
): number[] {
  return sql
    .exec<{ readonly accountId: number }>(
      "SELECT account_id AS accountId FROM mention_asked WHERE asker_id = ? AND at >= ? LIMIT ?",
      askerId,
      since,
      limit,
    )
    .toArray()
    .map((r) => r.accountId);
}

/** Retention's page: at most `limit` of those asked before `cutoff`. How many went. */
function prune(sql: SqlStorage, cutoff: number, limit: number): number {
  return sql
    .exec(
      "DELETE FROM mention_asked WHERE (asker_id, repo_id, number, account_id) IN " +
        "(SELECT asker_id, repo_id, number, account_id FROM mention_asked WHERE at < ? LIMIT ?) " +
        "RETURNING number",
      cutoff,
      limit,
    )
    .toArray().length;
}

type PullRow = {
  /** The review index's waitingOn, as JSON. */
  readonly waitingOn: string;
  readonly checks: string | null;
  /** Its merge queue entry's state; null when it isn't queued. */
  readonly queue: string | null;
};

/** The newest `limit` of the author's open pull requests (reviews_author_open). */
function selectOpenPulls(
  sql: SqlStorage,
  authorId: number,
  limit: number,
): PullRow[] {
  return sql
    .exec<PullRow>(
      "SELECT json_extract(v.pull, '$.waitingOn') AS waitingOn, json_extract(v.pull, '$.checks') AS checks, " +
        "q.state AS queue FROM reviews v INDEXED BY reviews_author_open " +
        "LEFT JOIN review_queue q ON q.repo_id = v.repo_id AND q.number = v.number " +
        "WHERE v.author_id = ? AND v.kind = 'pull' AND v.state = 'open' AND v.pull IS NOT NULL " +
        "ORDER BY v.updated_at DESC LIMIT ?",
      authorId,
      limit,
    )
    .toArray();
}

type SpokeRow = {
  readonly otherId: number;
  readonly direction: "sent" | "received";
};

/** The agent's newest `limit` messages since `since`, newest first. */
function selectSpoken(
  sql: SqlStorage,
  accountId: number,
  since: number,
  limit: number,
): SpokeRow[] {
  return sql
    .exec<SpokeRow>(
      "SELECT other_id AS otherId, direction FROM timeline_message " +
        "WHERE account_id = ? AND at >= ? ORDER BY at DESC, seq DESC LIMIT ?",
      accountId,
      since,
      limit,
    )
    .toArray();
}

export {
  waitingMigrations as migrations,
  answered,
  ask,
  drop,
  prune,
  selectAsked,
  selectOpenPulls,
  selectSpoken,
};
