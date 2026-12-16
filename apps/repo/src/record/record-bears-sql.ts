// The record aspect's tables for decisions that bear on other repositories (record-bears.ts,
// migrations/record/0015-bears.sql): at a decision's repository, its marks, what each repository was
// given and what's still to send; at the repository it bears on, what was carried there.
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Bears from "./record-bears.ts";

/** A decided decision, as the record indexed it: what a bearing is made from. */
type BearRow = {
  readonly path: string;
  readonly project: string;
  readonly title: string;
  readonly front: string;
  readonly body: string;
  readonly decided_at: number | null;
  readonly decided_by: string | null;
};

const BEAR_COLUMNS =
  "path, project, title, front, body, decided_at, decided_by FROM record_files";

function markBears(sql: SqlStorage, path: string): void {
  sql.exec(
    "INSERT OR IGNORE INTO record_bears_pending (path) VALUES (?)",
    path,
  );
}

/**
 * Mark every decision carried, or that might be: after a rebuild replaced the index whole (`files`),
 * or the index went (only what was given, so it's taken back).
 */
function markBearsAll(sql: SqlStorage, files: boolean): void {
  sql.exec(
    "INSERT OR IGNORE INTO record_bears_pending (path) SELECT DISTINCT path FROM record_bears_told",
  );
  if (files)
    sql.exec(
      "INSERT OR IGNORE INTO record_bears_pending (path) SELECT path FROM record_files " +
        "WHERE kind = 'decision' AND decided_at IS NOT NULL",
    );
}

/** Whether a step has anything to do: marks to read or sends to make. */
function anyBears(sql: SqlStorage): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM record_bears_pending UNION ALL SELECT 1 FROM record_bears_out LIMIT 1",
      )
      .toArray().length > 0
  );
}

function selectBearsPending(sql: SqlStorage, limit: number): string[] {
  return sql
    .exec<{ path: string }>(
      "SELECT path FROM record_bears_pending ORDER BY path LIMIT ?",
      limit,
    )
    .toArray()
    .map((r) => r.path);
}

function deleteBearsPending(sql: SqlStorage, path: string): void {
  sql.exec("DELETE FROM record_bears_pending WHERE path = ?", path);
}

/** The decision files among `paths` (≤ the step's page), decided or not. */
function selectBearRows(sql: SqlStorage, paths: readonly string[]): BearRow[] {
  return sql
    .exec<BearRow>(
      "SELECT " +
        BEAR_COLUMNS +
        " WHERE kind = 'decision' AND path IN (SELECT value FROM json_each(?))",
      JSON.stringify(paths),
    )
    .toArray();
}

/** What each repository was last given of `path` (≤ MAX_BEARS). */
function selectBearsTold(
  sql: SqlStorage,
  path: string,
): { readonly repoId: number; readonly row: string }[] {
  return sql
    .exec<{ repoId: number; row: string }>(
      "SELECT repo_id AS repoId, row FROM record_bears_told WHERE path = ? ORDER BY repo_id",
      path,
    )
    .toArray();
}

function putBearsTold(
  sql: SqlStorage,
  path: string,
  repoId: number,
  row: string,
): void {
  sql.exec(
    "INSERT INTO record_bears_told (path, repo_id, row) VALUES (?, ?, ?) " +
      "ON CONFLICT (path, repo_id) DO UPDATE SET row = excluded.row",
    path,
    repoId,
    row,
  );
}

function deleteBearsTold(sql: SqlStorage, path: string, repoId: number): void {
  sql.exec(
    "DELETE FROM record_bears_told WHERE path = ? AND repo_id = ?",
    path,
    repoId,
  );
}

/** A send to make: the newest replaces any still waiting for the same (path, repository). */
function putBearsOut(
  sql: SqlStorage,
  path: string,
  repoId: number,
  v: number,
  row: string | null,
): void {
  sql.exec(
    "INSERT INTO record_bears_out (path, repo_id, v, row) VALUES (?, ?, ?, ?) " +
      "ON CONFLICT (path, repo_id) DO UPDATE SET v = excluded.v, row = excluded.row",
    path,
    repoId,
    v,
    row,
  );
}

function selectBearsOut(
  sql: SqlStorage,
  limit: number,
): {
  readonly path: string;
  readonly repoId: number;
  readonly v: number;
  readonly row: string | null;
}[] {
  return sql
    .exec<{ path: string; repoId: number; v: number; row: string | null }>(
      "SELECT path, repo_id AS repoId, v, row FROM record_bears_out ORDER BY v, path, repo_id LIMIT ?",
      limit,
    )
    .toArray();
}

/** A send made: gone, unless a newer one for the same (path, repository) took its place. */
function deleteBearsOut(
  sql: SqlStorage,
  path: string,
  repoId: number,
  v: number,
): void {
  sql.exec(
    "DELETE FROM record_bears_out WHERE path = ? AND repo_id = ? AND v = ?",
    path,
    repoId,
    v,
  );
}

/**
 * At the repository it bears on: keep what was carried, with the issues here it names, unless a newer
 * version is already kept.
 */
function putBearing(sql: SqlStorage, body: Bears.BearingBody): void {
  const kept = sql
    .exec<{ v: number }>(
      "SELECT v FROM record_bearing WHERE source_repo_id = ? AND path = ?",
      body.sourceRepoId,
      body.path,
    )
    .toArray()[0];
  if (kept !== undefined && kept.v >= body.v) return;
  sql.exec(
    "INSERT INTO record_bearing (source_repo_id, path, v, row, decided_at) VALUES (?, ?, ?, ?, ?) " +
      "ON CONFLICT (source_repo_id, path) DO UPDATE SET v = excluded.v, row = excluded.row, " +
      "decided_at = excluded.decided_at",
    body.sourceRepoId,
    body.path,
    body.v,
    body.decision === null ? null : JSON.stringify(body.decision),
    body.decision?.decidedAt ?? null,
  );
  sql.exec(
    "DELETE FROM record_bearing_issue WHERE source_repo_id = ? AND path = ?",
    body.sourceRepoId,
    body.path,
  );
  for (const n of body.decision?.issues ?? [])
    sql.exec(
      "INSERT OR IGNORE INTO record_bearing_issue (number, source_repo_id, path) VALUES (?, ?, ?)",
      n,
      body.sourceRepoId,
      body.path,
    );
}

type BearingRow = { sourceRepoId: number; path: string; row: string };

const decisionOf = (r: BearingRow): Bears.DecisionHere => ({
  // Written by putBearing from a body PUT /record/bearing's parse checked, or the step's own.
  ...(JSON.parse(r.row) as Bears.Bearing),
  repoId: r.sourceRepoId,
  path: r.path,
});

/** What bears on this repository, newest first, `limit` from `offset`: one index range. */
function selectBearing(
  sql: SqlStorage,
  limit: number,
  offset: number,
): Bears.DecisionHere[] {
  return sql
    .exec<BearingRow>(
      "SELECT source_repo_id AS sourceRepoId, path, row FROM record_bearing " +
        "INDEXED BY record_bearing_newest WHERE row IS NOT NULL ORDER BY decided_at DESC LIMIT ? OFFSET ?",
      limit,
      offset,
    )
    .toArray()
    .map(decisionOf);
}

/** Those that name issue `number`, newest first, at most `limit`: one primary-key range. */
function selectNaming(
  sql: SqlStorage,
  number: number,
  limit: number,
): Bears.DecisionHere[] {
  return sql
    .exec<BearingRow>(
      "SELECT b.source_repo_id AS sourceRepoId, b.path, b.row FROM record_bearing_issue i " +
        "JOIN record_bearing b ON b.source_repo_id = i.source_repo_id AND b.path = i.path " +
        "WHERE i.number = ? AND b.row IS NOT NULL ORDER BY b.decided_at DESC LIMIT ?",
      number,
      limit,
    )
    .toArray()
    .map(decisionOf);
}

/** How many bear on this repository, counted to `cap`. */
function countBearing(sql: SqlStorage, cap: number): number {
  return sql
    .exec<{ n: number }>(
      "SELECT COUNT(*) AS n FROM (SELECT 1 FROM record_bearing INDEXED BY record_bearing_newest " +
        "WHERE row IS NOT NULL LIMIT ?)",
      cap,
    )
    .one().n;
}

export type { BearRow };
export {
  anyBears,
  deleteBearsOut,
  deleteBearsPending,
  deleteBearsTold,
  markBears,
  markBearsAll,
  countBearing,
  putBearing,
  putBearsOut,
  putBearsTold,
  selectBearRows,
  selectBearing,
  selectBearsOut,
  selectBearsPending,
  selectBearsTold,
  selectNaming,
};
