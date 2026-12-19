// The overlaps aspect's table (migrations/overlaps): one row per open branch, the paths it changes
// against its base. Every statement reads or writes one row by a key, or a page of at most PAGE + 1
// rows by ref.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/overlaps/0001-branches.sql";
import type * as Overlaps from "./overlaps.ts";

const overlapsMigrations: readonly Migration[] = [
  { aspect: "overlaps", version: 1, name: "branches", sql: migration0001 },
];

type RowSql = {
  readonly ref: string;
  readonly baseRef: string;
  readonly headOid: string;
  readonly paths: string;
  readonly wide: string | null;
  readonly pull: number | null;
  readonly listed: string;
};

const COLUMNS =
  "ref, base_ref AS baseRef, head_oid AS headOid, paths, wide, pull, listed";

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
      "INSERT INTO overlap_branches (ref, base_ref, head_oid, paths, wide, pull) VALUES (?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT (ref) DO UPDATE SET base_ref = excluded.base_ref, head_oid = excluded.head_oid, " +
        "paths = excluded.paths, wide = excluded.wide, pull = excluded.pull " +
        "WHERE base_ref IS NOT excluded.base_ref OR head_oid IS NOT excluded.head_oid OR " +
        "paths IS NOT excluded.paths OR wide IS NOT excluded.wide OR pull IS NOT excluded.pull " +
        "RETURNING ref",
      row.ref,
      row.baseRef,
      row.headOid,
      row.paths.join("\n"),
      row.wide,
      row.pull,
    )
    .toArray();
  return changed.length > 0;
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

export {
  overlapsMigrations as migrations,
  selectByPull,
  selectPage,
  putMeasure,
  setListed,
  releasePull,
};
