// The overlaps aspect's table (migrations/overlaps): one row per open branch, the paths it changes
// against its base. Every statement reads or writes one row by a key, or a page of at most PAGE + 1
// rows by ref.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/overlaps/0001-branches.sql";
import migration0002 from "../../migrations/overlaps/0002-pushed.sql";
import type * as Overlaps from "./overlaps.ts";

const overlapsMigrations: readonly Migration[] = [
  { aspect: "overlaps", version: 1, name: "branches", sql: migration0001 },
  { aspect: "overlaps", version: 2, name: "pushed", sql: migration0002 },
];

type RowSql = {
  readonly ref: string;
  readonly baseRef: string;
  readonly headOid: string;
  readonly paths: string;
  readonly wide: string | null;
  readonly pull: number | null;
  readonly listed: string;
  readonly pushedAt: number;
  readonly agentId: number | null;
  readonly ownerId: number | null;
};

const COLUMNS =
  "ref, base_ref AS baseRef, head_oid AS headOid, paths, wide, pull, listed, pushed_at AS pushedAt, agent_id AS agentId, owner_id AS ownerId";

/** Paths are newline-joined (a path never holds a newline: git refuses one in a tree entry). */
const pathsOf = (text: string): string[] =>
  text === "" ? [] : text.split("\n");

function numbers(json: string): number[] {
  const v: unknown = JSON.parse(json);
  return Array.isArray(v)
    ? v.filter((x): x is number => typeof x === "number")
    : [];
}

function fromRow(r: RowSql): Overlaps.Row {
  return {
    ref: r.ref,
    baseRef: r.baseRef,
    headOid: r.headOid,
    paths: pathsOf(r.paths),
    wide: r.wide === "capped" || r.wide === "unrelated" ? r.wide : null,
    pull: r.pull,
    listed: numbers(r.listed),
    pushedAt: r.pushedAt,
    agentId: r.agentId,
    ownerId: r.ownerId,
  };
}

/** Pull request `number`'s row, if it has one. One read through overlap_branches_pull. */
function selectByPull(
  sql: SqlStorage,
  number: number,
): Overlaps.Row | undefined {
  const r = sql
    .exec<RowSql>(
      "SELECT " + COLUMNS + " FROM overlap_branches WHERE pull = ?",
      number,
    )
    .toArray()[0];
  return r === undefined ? undefined : fromRow(r);
}

/** The rows after `after` by ref, at most `limit`: a page of the open branches' rows. */
function selectPage(
  sql: SqlStorage,
  after: string,
  limit: number,
): Overlaps.Row[] {
  return sql
    .exec<RowSql>(
      "SELECT " +
        COLUMNS +
        " FROM overlap_branches WHERE ref > ? ORDER BY ref LIMIT ?",
      after,
      limit,
    )
    .toArray()
    .map(fromRow);
}

/**
 * `row.ref`'s measure, keeping what its last check named. Writes only when something it holds
 * changed (rule 3): whether it wrote. A pull request taking a branch's row takes it whole; another
 * row holding that pull request (its head moved to another branch) lets go of it first.
 */
function putMeasure(
  sql: SqlStorage,
  row: Omit<Overlaps.Row, "listed">,
): boolean {
  if (row.pull !== null)
    sql.exec(
      "UPDATE overlap_branches SET pull = NULL WHERE pull = ? AND ref != ?",
      row.pull,
      row.ref,
    );
  const changed = sql
    .exec(
      "INSERT INTO overlap_branches (ref, base_ref, head_oid, paths, wide, pull, pushed_at, agent_id, owner_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT (ref) DO UPDATE SET base_ref = excluded.base_ref, head_oid = excluded.head_oid, " +
        "paths = excluded.paths, wide = excluded.wide, pull = excluded.pull, pushed_at = excluded.pushed_at, " +
        "agent_id = excluded.agent_id, owner_id = excluded.owner_id " +
        "WHERE base_ref IS NOT excluded.base_ref OR head_oid IS NOT excluded.head_oid OR " +
        "paths IS NOT excluded.paths OR wide IS NOT excluded.wide OR pull IS NOT excluded.pull " +
        "RETURNING ref",
      row.ref,
      row.baseRef,
      row.headOid,
      row.paths.join("\n"),
      row.wide,
      row.pull,
      row.pushedAt,
      row.agentId,
      row.ownerId,
    )
    .toArray();
  return changed.length > 0;
}

/** Branch `ref`'s row, if it has one. One read by key. */
function selectBranch(sql: SqlStorage, ref: string): Overlaps.Row | undefined {
  const r = sql
    .exec<RowSql>(
      "SELECT " + COLUMNS + " FROM overlap_branches WHERE ref = ?",
      ref,
    )
    .toArray()[0];
  return r === undefined ? undefined : fromRow(r);
}

/** The `limit` most recently pushed open branches, newest first: the synchronous reads' page. */
function selectRecent(sql: SqlStorage, limit: number): Overlaps.Row[] {
  return sql
    .exec<RowSql>(
      "SELECT " +
        COLUMNS +
        " FROM overlap_branches ORDER BY pushed_at DESC, ref LIMIT ?",
      limit,
    )
    .toArray()
    .map(fromRow);
}

/** Branch `ref` deleted, or its work all in the default branch (at `headOid`, if given): its row goes. What it held, if anything. */
function deleteBranch(
  sql: SqlStorage,
  ref: string,
  headOid?: string,
): Overlaps.Row | undefined {
  const row = selectBranch(sql, ref);
  if (row === undefined || (headOid !== undefined && row.headOid !== headOid))
    return undefined;
  sql.exec("DELETE FROM overlap_branches WHERE ref = ?", ref);
  return row;
}

/**
 * A sweep's re-measure of branch `ref` at `headOid` (its whole set against the default branch):
 * kept only if the row is still at that head and no pull request's (whose merge/compute measures
 * it), and written only when it changed.
 */
function keepMeasured(
  sql: SqlStorage,
  ref: string,
  headOid: string,
  paths: readonly string[],
  wide: Overlaps.Row["wide"],
): void {
  const text = paths.join("\n");
  sql.exec(
    "UPDATE overlap_branches SET paths = ?, wide = ? WHERE ref = ? AND head_oid = ? AND pull IS NULL " +
      "AND (paths IS NOT ? OR wide IS NOT ?)",
    text,
    wide,
    ref,
    headOid,
    text,
    wide,
  );
}

/** What `ref`'s last check named; written only when it changed. */
function setListed(
  sql: SqlStorage,
  ref: string,
  listed: readonly number[],
): void {
  const json = JSON.stringify(listed);
  sql.exec(
    "UPDATE overlap_branches SET listed = ? WHERE ref = ? AND listed IS NOT ?",
    json,
    ref,
    json,
  );
}

/**
 * Pull request `number` closed or merged: what its last check named, for re-checking. Its row goes
 * when `gone` (merged, or a head that isn't a branch here); otherwise the branch is still open work
 * and keeps its row, no longer a pull request's.
 */
function releasePull(
  sql: SqlStorage,
  number: number,
  merged: boolean,
): number[] {
  const row = selectByPull(sql, number);
  if (row === undefined) return [];
  if (merged || row.ref.startsWith("refs/pull/"))
    sql.exec("DELETE FROM overlap_branches WHERE ref = ?", row.ref);
  else
    sql.exec(
      "UPDATE overlap_branches SET pull = NULL, listed = '[]' WHERE ref = ?",
      row.ref,
    );
  return [...row.listed];
}

/** Whether the backfill was queued, or never needed. One read. */
function backfilled(sql: SqlStorage): boolean {
  return (
    sql.exec("SELECT 1 FROM overlaps_backfill WHERE one = 1").toArray().length >
    0
  );
}

function setBackfilled(sql: SqlStorage, at: number): void {
  sql.exec(
    "INSERT INTO overlaps_backfill (one, at) VALUES (1, ?) ON CONFLICT (one) DO NOTHING",
    at,
  );
}

export {
  overlapsMigrations as migrations,
  backfilled,
  setBackfilled,
  selectByPull,
  selectPage,
  putMeasure,
  selectBranch,
  selectRecent,
  deleteBranch,
  keepMeasured,
  setListed,
  releasePull,
};
