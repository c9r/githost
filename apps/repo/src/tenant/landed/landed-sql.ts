// The landed aspect's tables (migrations/landed), and the only code that reads or writes them.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../../migrations/landed/0001-landed.sql";
import type * as ReachSql from "../reach/reach-sql.ts";
import type * as Landed from "./landed.ts";

const landedMigrations: readonly Migration[] = [
  { aspect: "landed", version: 1, name: "landed", sql: migration0001 },
];

type CountsRow = { readonly quarters: string };

/** An outcome's counts as stored; undefined before its first landing. */
function selectOutcome(
  sql: SqlStorage,
  repoId: number,
  o: Pick<Landed.Outcome, "kind" | "number">,
): string | undefined {
  return sql
    .exec<CountsRow>(
      "SELECT quarters FROM landed WHERE repo_id = ? AND kind = ? AND number = ?",
      repoId,
      o.kind,
      o.number,
    )
    .toArray()[0]?.quarters;
}

/** A repository's counts as stored; undefined before its first landing. */
function selectRepo(sql: SqlStorage, repoId: number): string | undefined {
  return sql
    .exec<CountsRow>(
      "SELECT quarters FROM landed_repos WHERE repo_id = ?",
      repoId,
    )
    .toArray()[0]?.quarters;
}

/** An outcome's counts with a landing at `at` in them; the newest landing's pull request is its own. */
function putOutcome(
  sql: SqlStorage,
  repoId: number,
  o: Landed.Outcome,
  at: number,
  quarters: string,
): void {
  sql
    .exec(
      "INSERT INTO landed (repo_id, kind, number, last_at, pull, quarters) VALUES (?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT (repo_id, kind, number) DO UPDATE SET " +
        "pull = CASE WHEN excluded.last_at >= last_at THEN excluded.pull ELSE pull END, " +
        "last_at = MAX(last_at, excluded.last_at), quarters = excluded.quarters RETURNING repo_id",
      repoId,
      o.kind,
      o.number,
      at,
      o.pull,
      quarters,
    )
    .toArray();
}

function putRepo(
  sql: SqlStorage,
  repoId: number,
  at: number,
  quarters: string,
): void {
  sql
    .exec(
      "INSERT INTO landed_repos (repo_id, last_at, quarters) VALUES (?, ?, ?) " +
        "ON CONFLICT (repo_id) DO UPDATE SET last_at = MAX(last_at, excluded.last_at), " +
        "quarters = excluded.quarters RETURNING repo_id",
      repoId,
      at,
      quarters,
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

/** The fill's place in the feed: events before this seq are still to come; null: done. */
function fillBefore(sql: SqlStorage): number | null {
  return (
    sql
      .exec<{ before: number | null }>("SELECT before FROM landed_fill")
      .toArray()[0]?.before ?? null
  );
}

function setFillBefore(sql: SqlStorage, before: number | null): void {
  sql.exec("UPDATE landed_fill SET before = ? RETURNING id", before).toArray();
}

type FeedRow = {
  readonly seq: number;
  readonly at: number;
  readonly repoId: number;
  /** What it landed on its repository's default branch; null for an event that landed nothing. */
  readonly kind: "pull" | "push" | null;
  readonly number: number;
};

/** The `limit` feed events before `before`, newest first, each with what it landed. */
function selectFeedPage(
  sql: SqlStorage,
  before: number,
  limit: number,
): FeedRow[] {
  return sql
    .exec<FeedRow>(
      "SELECT e.seq, e.at, e.repo_id AS repoId, CAST(e.subject_id AS INTEGER) AS number, CASE " +
        "WHEN e.kind = 'pulls.merged' AND CAST(e.subject_id AS INTEGER) > 0 " +
        "AND e.payload ->> '$.baseRef' = 'refs/heads/' || r.default_branch THEN 'pull' " +
        "WHEN e.kind = 'refs.pushed' AND e.payload ->> '$.ref' = 'refs/heads/' || r.default_branch " +
        "AND e.payload ->> '$.reason' = 'push' " +
        "AND e.payload ->> '$.old' <> ?1 AND e.payload ->> '$.new' <> ?1 THEN 'push' END AS kind " +
        "FROM feed_events e LEFT JOIN repos r ON r.repo_id = e.repo_id " +
        "WHERE e.seq < ?2 ORDER BY e.seq DESC LIMIT ?3",
      "0".repeat(40),
      before,
      limit,
    )
    .toArray();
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
  any,
  fillBefore,
  landedMigrations as migrations,
  prune,
  putOutcome,
  putRepo,
  removeRepo,
  selectFeedPage,
  selectNewest,
  selectOutcome,
  selectRanks,
  selectRepo,
  selectRepos,
  setFillBefore,
};
