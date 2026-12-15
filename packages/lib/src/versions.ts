// Undo within the restore window (program design/lib.md, "Versions"): one window, one table
// convention and this helper, shared by every aspect that keeps prior versions (collab, ci, the git
// side). Each such aspect owns one `<aspect>_versions` table in its own migrations, with exactly the
// columns of sql/versions-example.sql, and calls these functions over its Domain's SqlStorage.
// - Rows are append-only. A restore writes the restored value as the new current value through the
//   aspect's own op and records a new version with reason "restore v<N>": history is never rewritten.
// - recordVersion goes in the same transactionSync as the change it records, and its `bytes` go to
//   the payer's usage; sweepVersions' `bytes` come off it.
// - Diffing, display and who may restore are each aspect's own, judged by its own policy.
//
// A departure from backend-sql, with its guard: the table name is a parameter concatenated into the
// statement, so the SQL isn't in a per-aspect *-sql.ts. One checked helper beats a copy of these
// five statements in every aspect. The name must match VERSIONS_TABLE, a fixed pattern a request
// can't reach, and is checked on every call; every value goes through a `?` placeholder.
import type { SqlStorage } from "@cloudflare/workers-types";
import { utf8Length } from "./bytes.ts";

/** How long a prior version, a kept tip or a deleted repository can be restored, days. Pages state it. */
const RESTORE_WINDOW_DAYS = 90;
/** RESTORE_WINDOW_DAYS in ms: a version's `kept_until` is its `at` plus this. */
const RESTORE_WINDOW_MS = RESTORE_WINDOW_DAYS * 24 * 3600_000;
/** What a versions table's name must match: an aspect's name, then `_versions`. */
const VERSIONS_TABLE = /^[a-z][a-z0-9_]*_versions$/;
/** The most versions one listVersions call returns: a page of history, not all of it. */
const MAX_VERSIONS_LIMIT = 100;
/** The most rows one sweepVersions call deletes, so a sweep stays bounded per alarm. */
const MAX_SWEEP_PAGE = 1000;

/** A change to record: the thing's value before it, who made it and why. */
interface VersionRecord {
  /** The aspect's own id for the thing, as text (collab encodes a composite id). */
  readonly thingId: string;
  /** The value before this change, as the aspect's own JSON. */
  readonly prior: string;
  /** The principal's id; undefined for the Domain's own alarm work. */
  readonly actor: number | undefined;
  /** "edit", "delete", "restore v3", … */
  readonly reason: string;
  /** When, ms since the epoch; it's kept until this plus RESTORE_WINDOW_MS. */
  readonly at: number;
}

/** What recordVersion wrote: the version's number, and `prior`'s UTF-8 bytes for the payer's usage. */
interface VersionRecorded {
  readonly version: number;
  readonly bytes: number;
}

/** A version as a history lists it, without its value. */
interface VersionSummary {
  readonly version: number;
  readonly actor: number | undefined;
  readonly reason: string;
  readonly at: number;
  readonly bytes: number;
}

/** A version with its value, to show or restore. */
interface Version extends VersionSummary {
  readonly thingId: string;
  readonly prior: string;
  readonly keptUntil: number;
}

/** A sweep's outcome: rows deleted, their bytes (to take off usage), and whether any are still due. */
interface VersionsSwept {
  readonly rows: number;
  readonly bytes: number;
  readonly more: boolean;
}

// Rows as SQL hands them back: NULL for no actor.
type SummaryRow = {
  version: number;
  actor: number | null;
  reason: string;
  at: number;
  bytes: number;
};
type VersionRow = SummaryRow & {
  thing_id: string;
  prior: string;
  kept_until: number;
};

/** `table`, if it's a versions table's name; else it throws, so no other text reaches a statement. */
function checkedTable(table: string): string {
  if (!VERSIONS_TABLE.test(table))
    throw new Error(
      "A versions table is named <aspect>_versions, lower case: " +
        JSON.stringify(table),
    );
  return table;
}

/** `n`, if it's an integer from 1 to `max`; else it throws, naming `what`. */
function checkedCount(what: string, n: number, max: number): number {
  if (!Number.isSafeInteger(n) || n < 1 || n > max)
    throw new RangeError(what + " is an integer from 1 to " + String(max));
  return n;
}

function summaryOf(row: SummaryRow): VersionSummary {
  return {
    version: row.version,
    actor: row.actor ?? undefined,
    reason: row.reason,
    at: row.at,
    bytes: row.bytes,
  };
}

/**
 * Record `record.prior` as the thing's next version (1 more than its last, from 1), kept until
 * `at` + RESTORE_WINDOW_MS. One statement, so the number can't be taken twice; call it in the
 * transactionSync of the change it records.
 */
function recordVersion(
  sql: SqlStorage,
  table: string,
  record: VersionRecord,
): VersionRecorded {
  const name = checkedTable(table);
  const bytes = utf8Length(record.prior);
  const row = sql
    .exec<{ version: number; bytes: number }>(
      "INSERT INTO " +
        name +
        " (thing_id, version, prior, bytes, actor, reason, at, kept_until) " +
        "SELECT ?, COALESCE(MAX(version), 0) + 1, ?, ?, ?, ?, ?, ? " +
        "FROM " +
        name +
        " WHERE thing_id = ? " +
        "RETURNING version, bytes",
      record.thingId,
      record.prior,
      bytes,
      record.actor ?? null,
      record.reason,
      record.at,
      record.at + RESTORE_WINDOW_MS,
      record.thingId,
    )
    .one();
  return { version: row.version, bytes: row.bytes };
}

/**
 * The thing's versions, newest first, at most `limit` (1 to MAX_VERSIONS_LIMIT) of them, and only
 * those before version `before` when given: the next page starts before the last one listed.
 */
function listVersions(
  sql: SqlStorage,
  table: string,
  thingId: string,
  page: { readonly before?: number | undefined; readonly limit: number },
): VersionSummary[] {
  const name = checkedTable(table);
  const limit = checkedCount("limit", page.limit, MAX_VERSIONS_LIMIT);
  const columns = "SELECT version, actor, reason, at, bytes FROM " + name;
  const rows =
    page.before === undefined
      ? sql
          .exec<SummaryRow>(
            columns + " WHERE thing_id = ? ORDER BY version DESC LIMIT ?",
            thingId,
            limit,
          )
          .toArray()
      : sql
          .exec<SummaryRow>(
            columns +
              " WHERE thing_id = ? AND version < ? ORDER BY version DESC LIMIT ?",
            thingId,
            page.before,
            limit,
          )
          .toArray();
  return rows.map(summaryOf);
}

/**
 * The thing's version `version` with its value, or undefined. A version past `kept_until` still
 * reads until the sweep removes it.
 */
function readVersion(
  sql: SqlStorage,
  table: string,
  thingId: string,
  version: number,
): Version | undefined {
  const name = checkedTable(table);
  const row = sql
    .exec<VersionRow>(
      "SELECT thing_id, version, prior, bytes, actor, reason, at, kept_until FROM " +
        name +
        " WHERE thing_id = ? AND version = ?",
      thingId,
      version,
    )
    .next().value;
  if (row === undefined) return undefined;
  return {
    ...summaryOf(row),
    thingId: row.thing_id,
    prior: row.prior,
    keptUntil: row.kept_until,
  };
}

/**
 * Delete at most `page` (1 to MAX_SWEEP_PAGE) versions whose `kept_until` is before `now`, oldest
 * first, in one statement. The aspect takes `bytes` off the payer's usage and re-arms its alarm
 * while `more`, so each alarm's share stays bounded.
 */
function sweepVersions(
  sql: SqlStorage,
  table: string,
  now: number,
  options: { readonly page: number },
): VersionsSwept {
  const name = checkedTable(table);
  const page = checkedCount("page", options.page, MAX_SWEEP_PAGE);
  // A WITHOUT ROWID table: the page is picked by its primary key, through the kept_until index.
  const deleted = sql
    .exec<{ bytes: number }>(
      "DELETE FROM " +
        name +
        " WHERE (thing_id, version) IN (SELECT thing_id, version FROM " +
        name +
        " WHERE kept_until < ? ORDER BY kept_until LIMIT ?) " +
        "RETURNING bytes",
      now,
      page,
    )
    .toArray();
  const more =
    sql
      .exec<{ due: number }>(
        "SELECT 1 AS due FROM " + name + " WHERE kept_until < ? LIMIT 1",
        now,
      )
      .next().value !== undefined;
  return {
    rows: deleted.length,
    bytes: deleted.reduce((sum, row) => sum + row.bytes, 0),
    more,
  };
}

export type {
  Version,
  VersionRecord,
  VersionRecorded,
  VersionSummary,
  VersionsSwept,
};
export {
  MAX_SWEEP_PAGE,
  MAX_VERSIONS_LIMIT,
  RESTORE_WINDOW_DAYS,
  RESTORE_WINDOW_MS,
  VERSIONS_TABLE,
  listVersions,
  readVersion,
  recordVersion,
  sweepVersions,
};
