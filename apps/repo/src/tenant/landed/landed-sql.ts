// The landed aspect's tables (migrations/landed), and the only code that reads or writes them.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../../migrations/landed/0001-landed.sql";
import type * as ReachSql from "../reach/reach-sql.ts";
import type * as Landed from "./landed.ts";

const landedMigrations: readonly Migration[] = [
  { aspect: "landed", version: 1, name: "landed", sql: migration0001 },
];

/** One landing at `quarter`, added to a row's counts, which drop what's before `oldest`. */
const ADDED =
  "(SELECT json_group_object(key, value) FROM (SELECT key, value FROM json_each(quarters) " +
  "WHERE CAST(key AS INTEGER) >= ?2 AND key <> ?1 UNION ALL " +
  "SELECT ?1, 1 + COALESCE((SELECT value FROM json_each(quarters) WHERE key = ?1), 0)))";

/** Adds one landing to its outcome's row and its repository's. */
function add(
  sql: SqlStorage,
  repoId: number,
  o: Landed.Outcome,
  at: number,
  quarter: number,
  oldest: number,
): void {
  sql
    .exec(
      "INSERT INTO landed (repo_id, kind, number, last_at, pull, quarters) " +
        "VALUES (?3, ?4, ?5, ?6, ?7, json_object(?1, 1)) " +
        "ON CONFLICT (repo_id, kind, number) DO UPDATE SET " +
        "pull = CASE WHEN excluded.last_at >= last_at THEN excluded.pull ELSE pull END, " +
        "last_at = MAX(last_at, excluded.last_at), quarters = " +
        ADDED +
        " RETURNING repo_id",
      String(quarter),
      oldest,
      repoId,
      o.kind,
      o.number,
      at,
      o.pull,
    )
    .toArray();
  sql
    .exec(
      "INSERT INTO landed_repos (repo_id, last_at, quarters) VALUES (?3, ?4, json_object(?1, 1)) " +
        "ON CONFLICT (repo_id) DO UPDATE SET last_at = MAX(last_at, excluded.last_at), quarters = " +
        ADDED +
        " RETURNING repo_id",
      String(quarter),
      oldest,
      repoId,
      at,
    )
    .toArray();
}

type OutcomeRow = {
  readonly repoId: number;
  readonly kind: Landed.Kind;
  readonly number: number;
  readonly lastAt: number;
  readonly pull: number | null;
  readonly quarters: string;
};

/** The newest outcomes with a landing since `since`, at most `limit`, by their index. */
function selectNewest(
  sql: SqlStorage,
  since: number,
  limit: number,
): OutcomeRow[] {
  return sql
    .exec<OutcomeRow>(
      "SELECT repo_id AS repoId, kind, number, last_at AS lastAt, pull, quarters FROM landed " +
        "WHERE last_at >= ? ORDER BY last_at DESC LIMIT ?",
      since,
      limit,
    )
    .toArray();
}

type RepoRow = {
  readonly repoId: number;
  readonly lastAt: number;
  readonly quarters: string;
};

/** The repositories where anything landed while rows are kept, at most `limit`. */
function selectRepos(sql: SqlStorage, limit: number): RepoRow[] {
  return sql
    .exec<RepoRow>(
      "SELECT repo_id AS repoId, last_at AS lastAt, quarters FROM landed_repos ORDER BY repo_id LIMIT ?",
      limit,
    )
    .toArray();
}

/** The reader's rank on each of `repoIds` that's listed here. */
function selectRanks(
  sql: SqlStorage,
  rank: ReachSql.RankSql,
  repoIds: readonly number[],
): { readonly repoId: number; readonly rank: number }[] {
  return sql
    .exec<{ repoId: number; rank: number }>(
      "SELECT r.repo_id AS repoId, " +
        rank.sql +
        " AS rank FROM repos AS r WHERE r.repo_id IN (SELECT value FROM json_each(?))",
      ...rank.args,
      JSON.stringify(repoIds),
    )
    .toArray();
}

/** Deletes at most `limit` rows of each table with no landing since `cutoff`; how many of the most. */
function prune(sql: SqlStorage, cutoff: number, limit: number): number {
  const outcomes = sql
    .exec(
      "DELETE FROM landed WHERE (repo_id, kind, number) IN " +
        "(SELECT repo_id, kind, number FROM landed WHERE last_at < ? ORDER BY last_at LIMIT ?) RETURNING repo_id",
      cutoff,
      limit,
    )
    .toArray().length;
  const repos = sql
    .exec(
      "DELETE FROM landed_repos WHERE repo_id IN " +
        "(SELECT repo_id FROM landed_repos WHERE last_at < ? LIMIT ?) RETURNING repo_id",
      cutoff,
      limit,
    )
    .toArray().length;
  return Math.max(outcomes, repos);
}

function any(sql: SqlStorage): boolean {
  return (
    sql.exec("SELECT 1 AS one FROM landed_repos LIMIT 1").toArray().length > 0
  );
}

/** A removed repository's landings go with it. */
function removeRepo(sql: SqlStorage, repoId: number): void {
  sql
    .exec("DELETE FROM landed WHERE repo_id = ? RETURNING repo_id", repoId)
    .toArray();
  sql
    .exec(
      "DELETE FROM landed_repos WHERE repo_id = ? RETURNING repo_id",
      repoId,
    )
    .toArray();
}

export type { OutcomeRow };
export {
  add,
  any,
  landedMigrations as migrations,
  prune,
  removeRepo,
  selectNewest,
  selectRanks,
  selectRepos,
};
