// The ci aspect's dependency cache rows (migration ci 16). Only ci-caches-ops writes them.
import type { SqlStorage } from "@cloudflare/workers-types";

type Status = "uploading" | "ready" | "failed" | "deleted";

type CacheRow = {
  readonly id: number;
  readonly scope: string;
  readonly key: string;
  readonly version: string;
  readonly size: number;
  readonly status: Status;
  readonly runId: number | null;
  readonly jobId: number | null;
  readonly uploadId: string | null;
  readonly reservationId: string | null;
  readonly createdAt: number;
  readonly accessedAt: number;
};

/** A list's order: GitHub's sorts, as columns. */
type Sort = "created_at" | "accessed_at" | "size";

/** GitHub's list filters: a scope (`ref`) and a key prefix, each "" for any. */
interface Filter {
  readonly ref: string;
  readonly key: string;
}

const COLUMNS =
  "id, scope, key, version, size, status, run_id AS runId, job_id AS jobId, upload_id AS uploadId, reservation_id AS reservationId, created_at AS createdAt, accessed_at AS accessedAt";

const rowsOf = (cursor: Iterable<CacheRow>): CacheRow[] =>
  [...cursor].map((r) => ({ ...r }));

function select(sql: SqlStorage, id: number): CacheRow | undefined {
  return rowsOf(
    sql.exec<CacheRow>(`SELECT ${COLUMNS} FROM ci_caches WHERE id = ?`, id),
  )[0];
}

/** The newest ready entry in `scope` with `version` whose key is `key` (`exact`) or starts with it. */
function selectHit(
  sql: SqlStorage,
  scope: string,
  version: string,
  key: string,
  exact: boolean,
): CacheRow | undefined {
  return rowsOf(
    exact
      ? sql.exec<CacheRow>(
          `SELECT ${COLUMNS} FROM ci_caches WHERE scope = ? AND version = ? AND key = ? AND status = 'ready' ORDER BY id DESC LIMIT 1`,
          scope,
          version,
          key,
        )
      : sql.exec<CacheRow>(
          `SELECT ${COLUMNS} FROM ci_caches WHERE scope = ? AND version = ? AND key >= ? AND key < ? AND status = 'ready' ORDER BY created_at DESC, id DESC LIMIT 1`,
          scope,
          version,
          key,
          key + "\u{10ffff}",
        ),
  )[0];
}

function touch(sql: SqlStorage, id: number, now: number): void {
  sql.exec("UPDATE ci_caches SET accessed_at = ? WHERE id = ?", now, id);
}

/** Whether `scope` holds `key` at `version`, ready or uploading since `since`. */
function taken(
  sql: SqlStorage,
  scope: string,
  version: string,
  key: string,
  since: number,
): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM ci_caches WHERE scope = ? AND version = ? AND key = ? AND (status = 'ready' OR (status = 'uploading' AND created_at > ?)) LIMIT 1",
        scope,
        version,
        key,
        since,
      )
      .toArray().length > 0
  );
}

/** Bytes held: ready entries, and uploads begun since `since`. */
function used(sql: SqlStorage, since: number): number {
  return (
    sql
      .exec<{ n: number | null }>(
        "SELECT SUM(size) AS n FROM ci_caches WHERE status = 'ready' OR (status = 'uploading' AND created_at > ?)",
        since,
      )
      .one().n ?? 0
  );
}

function countReady(sql: SqlStorage): number {
  return sql
    .exec<{ n: number }>(
      "SELECT COUNT(*) AS n FROM ci_caches WHERE status = 'ready'",
    )
    .one().n;
}

/** The least recently used ready entries, at most `limit`. */
function selectLru(sql: SqlStorage, limit: number): CacheRow[] {
  return rowsOf(
    sql.exec<CacheRow>(
      `SELECT ${COLUMNS} FROM ci_caches WHERE status = 'ready' ORDER BY accessed_at, id LIMIT ?`,
      limit,
    ),
  );
}

function insert(
  sql: SqlStorage,
  e: {
    readonly scope: string;
    readonly key: string;
    readonly version: string;
    readonly size: number;
    readonly runId: number;
    readonly jobId: number;
    readonly reservationId: string;
    readonly now: number;
  },
): number {
  return sql
    .exec<{ id: number }>(
      "INSERT INTO ci_caches (scope, key, version, size, status, run_id, job_id, reservation_id, created_at, accessed_at) VALUES (?, ?, ?, ?, 'uploading', ?, ?, ?, ?, ?) RETURNING id",
      e.scope,
      e.key,
      e.version,
      e.size,
      e.runId,
      e.jobId,
      e.reservationId,
      e.now,
      e.now,
    )
    .one().id;
}

function setStatus(sql: SqlStorage, id: number, status: Status): void {
  sql.exec("UPDATE ci_caches SET status = ? WHERE id = ?", status, id);
}

function setUpload(sql: SqlStorage, id: number, uploadId: string): void {
  sql.exec("UPDATE ci_caches SET upload_id = ? WHERE id = ?", uploadId, id);
}

function where(f: Filter): { sql: string; args: (string | number)[] } {
  const w = ["status = 'ready'"];
  const args: (string | number)[] = [];
  if (f.ref !== "") {
    w.push("scope = ?");
    args.push(f.ref);
  }
  if (f.key !== "") {
    w.push("key >= ? AND key < ?");
    args.push(f.key, f.key + "\u{10ffff}");
  }
  return { sql: w.join(" AND "), args };
}

function count(sql: SqlStorage, f: Filter): number {
  const w = where(f);
  return sql
    .exec<{ n: number }>(
      `SELECT COUNT(*) AS n FROM ci_caches WHERE ${w.sql}`,
      ...w.args,
    )
    .one().n;
}

function selectPage(
  sql: SqlStorage,
  f: Filter,
  sort: Sort,
  asc: boolean,
  limit: number,
  offset: number,
): CacheRow[] {
  const w = where(f);
  const dir = asc ? "ASC" : "DESC";
  return rowsOf(
    sql.exec<CacheRow>(
      `SELECT ${COLUMNS} FROM ci_caches WHERE ${w.sql} ORDER BY ${sort} ${dir}, id ${dir} LIMIT ? OFFSET ?`,
      ...w.args,
      limit,
      offset,
    ),
  );
}

/** Ready entries with `key` exactly, in `ref` ("" for any), at most `limit`. */
function selectByKey(
  sql: SqlStorage,
  key: string,
  ref: string,
  limit: number,
): CacheRow[] {
  return rowsOf(
    ref === ""
      ? sql.exec<CacheRow>(
          `SELECT ${COLUMNS} FROM ci_caches WHERE key = ? AND status = 'ready' LIMIT ?`,
          key,
          limit,
        )
      : sql.exec<CacheRow>(
          `SELECT ${COLUMNS} FROM ci_caches WHERE key = ? AND scope = ? AND status = 'ready' LIMIT ?`,
          key,
          ref,
          limit,
        ),
  );
}

function countByKey(sql: SqlStorage, key: string, ref: string): number {
  return (
    ref === ""
      ? sql.exec<{ n: number }>(
          "SELECT COUNT(*) AS n FROM ci_caches WHERE key = ? AND status = 'ready'",
          key,
        )
      : sql.exec<{ n: number }>(
          "SELECT COUNT(*) AS n FROM ci_caches WHERE key = ? AND scope = ? AND status = 'ready'",
          key,
          ref,
        )
  ).one().n;
}

function selectPolicy(sql: SqlStorage): number | undefined {
  return sql
    .exec<{ n: number }>(
      "SELECT max_bytes AS n FROM ci_cache_policy WHERE one = 1",
    )
    .toArray()[0]?.n;
}

function setPolicy(sql: SqlStorage, bytes: number): void {
  sql.exec(
    "INSERT INTO ci_cache_policy (one, max_bytes) VALUES (1, ?) ON CONFLICT (one) DO UPDATE SET max_bytes = excluded.max_bytes",
    bytes,
  );
}

export type { CacheRow as Row, Filter, Sort, Status };
export {
  count,
  countByKey,
  countReady,
  insert,
  select,
  selectByKey,
  selectHit,
  selectLru,
  selectPage,
  selectPolicy,
  setPolicy,
  setStatus,
  setUpload,
  taken,
  touch,
  used,
};
