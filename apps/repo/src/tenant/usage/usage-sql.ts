// The usage aspect's tables (migrations/usage/), and the only code that reads or writes them. One
// object is one Tenant, so no row carries the tenant. Every RETURNING cursor is read (`.one()` /
// `.toArray()`): in workerd an unread one fails the object's commit.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../../migrations/usage/0001-usage.sql";
import migration0002 from "../../../migrations/usage/0002-limits-words.sql";
import migration0003 from "../../../migrations/usage/0003-instance-caps.sql";
import type { Migration } from "@githost/lib/migrate";
import type * as Usage from "./usage.ts";

const migrations: readonly Migration[] = [
  { aspect: "usage", version: 1, name: "usage", sql: migration0001 },
  { aspect: "usage", version: 2, name: "limits-words", sql: migration0002 },
  { aspect: "usage", version: 3, name: "instance-caps", sql: migration0003 },
];

// ---- the instance's caps ----

/** The repository cap a site administrator set; undefined for the default. */
function selectRepositoryCap(sql: SqlStorage): number | undefined {
  return sql
    .exec<{ repositories: number }>(
      "SELECT repositories FROM usage_caps WHERE id = 1",
    )
    .toArray()[0]?.repositories;
}

function upsertRepositoryCap(sql: SqlStorage, repositories: number): number {
  return sql
    .exec<{ repositories: number }>(
      "INSERT INTO usage_caps (id, repositories) VALUES (1, ?) " +
        "ON CONFLICT (id) DO UPDATE SET repositories = excluded.repositories " +
        "RETURNING repositories",
      repositories,
    )
    .one().repositories;
}

// ---- limits ----

type LimitsRow = {
  readonly unlimited: number;
  readonly plan: string;
  readonly label: string;
  readonly account: string;
  readonly page: string;
  readonly grace: number;
  readonly storageBytes: number;
  readonly repoCount: number;
  readonly ciSeconds: number;
};

const LIMITS_COLUMNS =
  "unlimited, plan, label, account, page, grace, storage_bytes AS storageBytes, repo_count AS repoCount, ci_seconds AS ciSeconds";

function fromLimitsRow(row: LimitsRow): Usage.Limits {
  return row.unlimited === 1
    ? { unlimited: true, plan: row.plan }
    : {
        unlimited: false,
        plan: row.plan,
        label: row.label,
        account: row.account,
        page: row.page,
        grace: row.grace,
        storageBytes: row.storageBytes,
        repoCount: row.repoCount,
        ciSeconds: row.ciSeconds,
      };
}

/** The payer's limits; undefined before Account's first `account/plan`. */
function selectLimits(sql: SqlStorage): Usage.Limits | undefined {
  const row = sql
    .exec<LimitsRow>("SELECT " + LIMITS_COLUMNS + " FROM limits WHERE id = 1")
    .toArray()[0];
  return row === undefined ? undefined : fromLimitsRow(row);
}

function upsertLimits(sql: SqlStorage, limits: Usage.Limits): Usage.Limits {
  const capped = limits.unlimited
    ? {
        label: "",
        account: "",
        page: "",
        grace: 1,
        storageBytes: 0,
        repoCount: 0,
        ciSeconds: 0,
      }
    : limits;
  return fromLimitsRow(
    sql
      .exec<LimitsRow>(
        "INSERT INTO limits (id, unlimited, plan, label, account, page, grace, storage_bytes, repo_count, ci_seconds) " +
          "VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET unlimited = excluded.unlimited, " +
          "plan = excluded.plan, label = excluded.label, account = excluded.account, page = excluded.page, grace = excluded.grace, storage_bytes = excluded.storage_bytes, " +
          "repo_count = excluded.repo_count, ci_seconds = excluded.ci_seconds RETURNING " +
          LIMITS_COLUMNS,
        limits.unlimited ? 1 : 0,
        limits.plan,
        capped.label,
        capped.account,
        capped.page,
        capped.grace,
        capped.storageBytes,
        capped.repoCount,
        capped.ciSeconds,
      )
      .one(),
  );
}

// ---- usage (the settled totals) ----

type TotalsRow = {
  readonly storageBytes: number;
  readonly repoCount: number;
};

const TOTALS_COLUMNS = "storage_bytes AS storageBytes, repo_count AS repoCount";

function selectTotals(sql: SqlStorage): TotalsRow {
  return (
    sql
      .exec<TotalsRow>("SELECT " + TOTALS_COLUMNS + " FROM usage WHERE id = 1")
      .toArray()[0] ?? { storageBytes: 0, repoCount: 0 }
  );
}

/** Add the deltas (which may be negative) to the totals, never below 0; returns the new totals. */
function addTotals(
  sql: SqlStorage,
  storageDelta: number,
  repoDelta: number,
): TotalsRow {
  return sql
    .exec<TotalsRow>(
      "INSERT INTO usage (id, storage_bytes, repo_count) VALUES (1, MAX(0, ?), MAX(0, ?)) " +
        "ON CONFLICT (id) DO UPDATE SET storage_bytes = MAX(0, storage_bytes + ?), repo_count = MAX(0, repo_count + ?) " +
        "RETURNING " +
        TOTALS_COLUMNS,
      storageDelta,
      repoDelta,
      storageDelta,
      repoDelta,
    )
    .one();
}

// ---- usage_periods ----

type PeriodRow = {
  readonly ciSeconds: number;
  readonly engineSeconds: number;
};

const PERIOD_COLUMNS =
  "ci_seconds AS ciSeconds, engine_seconds AS engineSeconds";

function selectPeriod(sql: SqlStorage, period: string): PeriodRow {
  return (
    sql
      .exec<PeriodRow>(
        "SELECT " + PERIOD_COLUMNS + " FROM usage_periods WHERE period = ?",
        period,
      )
      .toArray()[0] ?? { ciSeconds: 0, engineSeconds: 0 }
  );
}

function addCiSeconds(
  sql: SqlStorage,
  period: string,
  seconds: number,
): PeriodRow {
  return sql
    .exec<PeriodRow>(
      "INSERT INTO usage_periods (period, ci_seconds) VALUES (?, ?) " +
        "ON CONFLICT (period) DO UPDATE SET ci_seconds = ci_seconds + excluded.ci_seconds RETURNING " +
        PERIOD_COLUMNS,
      period,
      seconds,
    )
    .one();
}

function addEngineSeconds(
  sql: SqlStorage,
  period: string,
  seconds: number,
): PeriodRow {
  return sql
    .exec<PeriodRow>(
      "INSERT INTO usage_periods (period, engine_seconds) VALUES (?, ?) " +
        "ON CONFLICT (period) DO UPDATE SET engine_seconds = engine_seconds + excluded.engine_seconds RETURNING " +
        PERIOD_COLUMNS,
      period,
      seconds,
    )
    .one();
}

// ---- usage_repos ----

type RepoBytesRow = {
  readonly repoId: number;
  readonly bytes: number;
};

/** Add `delta` (which may be negative) to a repository's bytes, never below 0. */
function addRepoBytes(
  sql: SqlStorage,
  repoId: number,
  delta: number,
): RepoBytesRow {
  return sql
    .exec<RepoBytesRow>(
      "INSERT INTO usage_repos (repo_id, bytes) VALUES (?, MAX(0, ?)) " +
        "ON CONFLICT (repo_id) DO UPDATE SET bytes = MAX(0, bytes + ?) RETURNING repo_id AS repoId, bytes",
      repoId,
      delta,
      delta,
    )
    .one();
}

/** Forget a repository (a purge, a transfer out). → the bytes it counted. */
function deleteRepoBytes(sql: SqlStorage, repoId: number): number {
  return (
    sql
      .exec<{ bytes: number }>(
        "DELETE FROM usage_repos WHERE repo_id = ? RETURNING bytes",
        repoId,
      )
      .toArray()[0]?.bytes ?? 0
  );
}

/** The payer's `n` largest repositories by stored bytes (their names are the directory's). */
function selectLargest(sql: SqlStorage, n: number): RepoBytesRow[] {
  return sql
    .exec<RepoBytesRow>(
      "SELECT repo_id AS repoId, bytes FROM usage_repos WHERE bytes > 0 ORDER BY bytes DESC, repo_id LIMIT ?",
      n,
    )
    .toArray();
}

// ---- reservations ----

type ReservationRow = {
  readonly reservationId: number;
  readonly repoId: number;
  readonly bytes: number;
  readonly repo: number;
  readonly use: Usage.Use;
  readonly createdAt: number;
  readonly expiresAt: number;
};

const RESERVATION_COLUMNS =
  "reservation_id AS reservationId, repo_id AS repoId, bytes, repo, use_kind AS use, " +
  "created_at AS createdAt, expires_at AS expiresAt";

/** What unexpired reservations hold: bytes, and repository slots. */
function selectReserved(
  sql: SqlStorage,
  now: number,
): { readonly bytes: number; readonly repos: number } {
  return sql
    .exec<{ bytes: number; repos: number }>(
      "SELECT COALESCE(SUM(bytes), 0) AS bytes, COALESCE(SUM(repo), 0) AS repos FROM reservations WHERE expires_at > ?",
      now,
    )
    .one();
}

function insertReservation(
  sql: SqlStorage,
  r: {
    readonly repoId: number;
    readonly bytes: number;
    readonly repo: boolean;
    readonly use: Usage.Use;
    readonly createdAt: number;
    readonly expiresAt: number;
  },
): ReservationRow {
  return sql
    .exec<ReservationRow>(
      "INSERT INTO reservations (repo_id, bytes, repo, use_kind, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING " +
        RESERVATION_COLUMNS,
      r.repoId,
      r.bytes,
      r.repo ? 1 : 0,
      r.use,
      r.createdAt,
      r.expiresAt,
    )
    .one();
}

/** Release a reservation; what it held, or undefined when it's gone (settled, expired, unknown). */
function deleteReservation(
  sql: SqlStorage,
  reservationId: number,
): ReservationRow | undefined {
  return sql
    .exec<ReservationRow>(
      "DELETE FROM reservations WHERE reservation_id = ? RETURNING " +
        RESERVATION_COLUMNS,
      reservationId,
    )
    .toArray()[0];
}

/** Release up to `limit` expired reservations; returns how many. */
function deleteExpiredReservations(
  sql: SqlStorage,
  now: number,
  limit: number,
): number {
  return sql
    .exec<{ reservationId: number }>(
      "DELETE FROM reservations WHERE reservation_id IN " +
        "(SELECT reservation_id FROM reservations WHERE expires_at <= ? ORDER BY expires_at LIMIT ?) " +
        "RETURNING reservation_id AS reservationId",
      now,
      limit,
    )
    .toArray().length;
}

// ---- usage_applied ----

type AppliedKind = "settle" | "engine";

/** Record `id` as applied; false when it was before (so it isn't applied again). */
function insertApplied(
  sql: SqlStorage,
  kind: AppliedKind,
  id: string,
  at: number,
): boolean {
  return (
    sql
      .exec<{ id: string }>(
        "INSERT INTO usage_applied (kind, id, at) VALUES (?, ?, ?) ON CONFLICT (kind, id) DO NOTHING RETURNING id",
        kind,
        id,
        at,
      )
      .toArray().length > 0
  );
}

/** Forget up to `limit` applied ids recorded before `before`; returns how many. */
function pruneApplied(sql: SqlStorage, before: number, limit: number): number {
  return sql
    .exec<{ id: string }>(
      "DELETE FROM usage_applied WHERE rowid IN (SELECT rowid FROM usage_applied WHERE at < ? LIMIT ?) RETURNING id",
      before,
      limit,
    )
    .toArray().length;
}

// ---- ci_charges ----

/** Record charge `chargeKey`; false when it was recorded before (so it isn't applied again). */
function insertCharge(
  sql: SqlStorage,
  chargeKey: string,
  period: string,
  seconds: number,
  at: number,
): boolean {
  return (
    sql
      .exec<{ chargeKey: string }>(
        "INSERT INTO ci_charges (charge_key, period, seconds, at) VALUES (?, ?, ?, ?) " +
          "ON CONFLICT (charge_key) DO NOTHING RETURNING charge_key AS chargeKey",
        chargeKey,
        period,
        seconds,
        at,
      )
      .toArray().length > 0
  );
}

/** Forget up to `limit` charge keys recorded before `before`; returns how many. */
function pruneCharges(sql: SqlStorage, before: number, limit: number): number {
  return sql
    .exec<{ chargeKey: string }>(
      "DELETE FROM ci_charges WHERE charge_key IN (SELECT charge_key FROM ci_charges WHERE at < ? LIMIT ?) " +
        "RETURNING charge_key AS chargeKey",
      before,
      limit,
    )
    .toArray().length;
}

// ---- ci_notices ----

/** Record the notice for `period` at `level`; false when it was recorded before (so it isn't sent again). */
function insertNotice(
  sql: SqlStorage,
  period: string,
  level: 80 | 100,
  at: number,
): boolean {
  return (
    sql
      .exec<{ level: number }>(
        "INSERT INTO ci_notices (period, level, at) VALUES (?, ?, ?) ON CONFLICT (period, level) DO NOTHING RETURNING level",
        period,
        level,
        at,
      )
      .toArray().length > 0
  );
}

export type { TotalsRow, PeriodRow, RepoBytesRow, ReservationRow, AppliedKind };
export {
  migrations,
  selectLimits,
  upsertLimits,
  selectRepositoryCap,
  upsertRepositoryCap,
  selectTotals,
  addTotals,
  selectPeriod,
  addCiSeconds,
  addEngineSeconds,
  addRepoBytes,
  deleteRepoBytes,
  selectLargest,
  selectReserved,
  insertReservation,
  deleteReservation,
  deleteExpiredReservations,
  insertApplied,
  pruneApplied,
  insertCharge,
  pruneCharges,
  insertNotice,
};
