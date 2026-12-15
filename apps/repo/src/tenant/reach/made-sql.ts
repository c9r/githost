// The agents this Tenant knows another agent made (reach 0013): each one's chain, for the reads
// that have no request of its own to take it from. reach-sql.ts owns the migrations.
import type { SqlStorage } from "@cloudflare/workers-types";

type MadeRow = {
  readonly accountId: number;
  readonly anchorId: number;
  /** A JSON list of ids: its maker first, up to its person. */
  readonly chain: string;
  /** Away from home, its grant's repositories as last seen: a JSON list, null for every one. */
  readonly repos: string | null;
  /** When its request last said so; null at its home. */
  readonly seenAt: number | null;
};

const MADE_COLUMNS =
  "account_id AS accountId, anchor_id AS anchorId, chain, repos, seen_at AS seenAt";

function select(sql: SqlStorage, accountId: number): MadeRow | undefined {
  return sql
    .exec<MadeRow>(
      "SELECT " + MADE_COLUMNS + " FROM made_agents WHERE account_id = ?",
      accountId,
    )
    .toArray()[0];
}

function put(sql: SqlStorage, row: MadeRow): void {
  sql
    .exec(
      "INSERT INTO made_agents (account_id, anchor_id, chain, repos, seen_at) VALUES (?, ?, ?, ?, ?) " +
        "ON CONFLICT (account_id) DO UPDATE SET anchor_id = excluded.anchor_id, chain = excluded.chain, " +
        "repos = excluded.repos, seen_at = excluded.seen_at RETURNING account_id",
      row.accountId,
      row.anchorId,
      row.chain,
      row.repos,
      row.seenAt,
    )
    .toArray();
}

function remove(sql: SqlStorage, accountId: number): void {
  sql
    .exec(
      "DELETE FROM made_agents WHERE account_id = ? RETURNING account_id",
      accountId,
    )
    .toArray();
}

/** Forget up to `limit` agents of other homes last seen before `cutoff`, longest ago first. */
function prune(sql: SqlStorage, cutoff: number, limit: number): void {
  sql
    .exec(
      "DELETE FROM made_agents WHERE account_id IN (SELECT account_id FROM made_agents " +
        "WHERE seen_at IS NOT NULL AND seen_at < ? ORDER BY seen_at LIMIT ?) RETURNING account_id",
      cutoff,
      limit,
    )
    .toArray();
}

/**
 * What `left` was kept to here, kept for `accountId`, which it made or which was made below it: the
 * repositories it was shut out of, and where it held a role itself, no more than that. One that
 * isn't an agent's any more (`made` false) takes no role by it, only the lower where it has its own.
 */
function keepLimits(
  sql: SqlStorage,
  left: number,
  accountId: number,
  made: boolean,
): void {
  sql.exec(
    "INSERT INTO shut_out (repo_id, account_id) SELECT repo_id, ? FROM shut_out WHERE account_id = ? " +
      "ON CONFLICT DO NOTHING",
    accountId,
    left,
  );
  // A lower role held by both: the lower's, with its own limits, which the chain applied till now.
  const rank = (a: string): string =>
    "(CASE " +
    a +
    ".role WHEN 'read' THEN 1 WHEN 'triage' THEN 2 WHEN 'write' THEN 3 " +
    "WHEN 'maintain' THEN 4 ELSE 5 END)";
  sql.exec(
    "UPDATE access SET role = l.role, refs = COALESCE(access.refs, l.refs), " +
      "paths = COALESCE(access.paths, l.paths) FROM access AS l " +
      "WHERE l.account_id = ? AND l.repo_id = access.repo_id AND access.account_id = ? AND " +
      rank("l") +
      " < " +
      rank("access"),
    left,
    accountId,
  );
  if (made)
    sql.exec(
      "INSERT INTO access (repo_id, account_id, role, refs, paths) " +
        "SELECT repo_id, ?, role, refs, paths FROM access WHERE account_id = ? " +
        "ON CONFLICT DO NOTHING",
      accountId,
      left,
    );
}

export type { MadeRow };
export { keepLimits, prune, put, remove, select };
