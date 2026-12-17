// The ratelimit aspect's DO SQL: RateBucket (primary windows), RateWrite (the secondary limit's
// sliding hour) and RateCap. Every statement is keyed or indexed; RateWrite holds at most an hour's
// limit of rows, since refused writes aren't recorded and older ones are pruned before counting.

import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../migrations/ratelimit/0001-initial.sql";
import migration0002 from "../../migrations/ratelimit/0002-owner-lease.sql";
import type { Migration } from "@githost/lib/migrate";
import type * as RateLimit from "@githost/lib/ratelimit";

/** The ratelimit aspect's migrations, spread into the Domain's list. Append only. */
const rateLimitMigrations: readonly Migration[] = [
  { aspect: "ratelimit", version: 1, name: "initial", sql: migration0001 },
  { aspect: "ratelimit", version: 2, name: "owner-lease", sql: migration0002 },
];

const BUCKET_COLUMNS = "accountId, bucket, reset, used";
const CAP_COLUMNS = "accountId, core, graphql, writesPerMinute, writesPerHour";

function selectRateBucket(
  sql: SqlStorage,
  ref: RateLimit.BucketRef,
): RateLimit.BucketVal | undefined {
  return sql
    .exec<RateLimit.BucketVal>(
      "SELECT " +
        BUCKET_COLUMNS +
        " FROM RateBucket WHERE accountId = ? AND bucket = ?",
      ref.accountId,
      ref.bucket,
    )
    .toArray()[0];
}

/** Set a bucket's window and use. */
function upsertRateBucket(
  sql: SqlStorage,
  bucket: RateLimit.BucketVal,
): RateLimit.BucketVal {
  return sql
    .exec<RateLimit.BucketVal>(
      "INSERT INTO RateBucket (" +
        BUCKET_COLUMNS +
        ") VALUES (?, ?, ?, ?) ON CONFLICT (accountId, bucket) DO UPDATE SET " +
        "reset = excluded.reset, used = excluded.used RETURNING " +
        BUCKET_COLUMNS,
      bucket.accountId,
      bucket.bucket,
      bucket.reset,
      bucket.used,
    )
    .one();
}

/** Drop writes at or before `before` (out of the hour's window). */
function pruneRateWrites(
  sql: SqlStorage,
  accountId: number,
  before: number,
): number {
  return sql
    .exec<{ at: number }>(
      "DELETE FROM RateWrite WHERE accountId = ? AND at <= ? RETURNING at",
      accountId,
      before,
    )
    .toArray().length;
}

/** The writes after `after`, and the oldest of them. */
function countRateWrites(
  sql: SqlStorage,
  accountId: number,
  after: number,
): RateLimit.WriteCount {
  return sql
    .exec<RateLimit.WriteCount>(
      "SELECT count(*) AS count, min(at) AS first FROM RateWrite WHERE accountId = ? AND at > ?",
      accountId,
      after,
    )
    .one();
}

function insertRateWrite(
  sql: SqlStorage,
  accountId: number,
  at: number,
): number {
  return sql
    .exec<{ at: number }>(
      "INSERT INTO RateWrite (accountId, at) VALUES (?, ?) RETURNING at",
      accountId,
      at,
    )
    .one().at;
}

function selectRateCap(
  sql: SqlStorage,
  accountId: number,
): RateLimit.CapVal | undefined {
  return sql
    .exec<RateLimit.CapVal>(
      "SELECT " + CAP_COLUMNS + " FROM RateCap WHERE accountId = ?",
      accountId,
    )
    .toArray()[0];
}

function upsertRateCap(
  sql: SqlStorage,
  cap: RateLimit.CapVal,
): RateLimit.CapVal {
  return sql
    .exec<RateLimit.CapVal>(
      "INSERT INTO RateCap (" +
        CAP_COLUMNS +
        ") VALUES (?, ?, ?, ?, ?) ON CONFLICT (accountId) DO UPDATE SET " +
        "core = excluded.core, graphql = excluded.graphql, " +
        "writesPerMinute = excluded.writesPerMinute, writesPerHour = excluded.writesPerHour " +
        "RETURNING " +
        CAP_COLUMNS,
      cap.accountId,
      cap.core,
      cap.graphql,
      cap.writesPerMinute,
      cap.writesPerHour,
    )
    .one();
}

/** Clear the caps (back to the defaults). */
function deleteRateCap(
  sql: SqlStorage,
  accountId: number,
): RateLimit.CapVal | undefined {
  return sql
    .exec<RateLimit.CapVal>(
      "DELETE FROM RateCap WHERE accountId = ? RETURNING " + CAP_COLUMNS,
      accountId,
    )
    .toArray()[0];
}

/** An agent's lease on its owner's shared bucket, as stored. */
type RateLeaseVal = {
  readonly accountId: number;
  readonly resource: string;
  readonly reset: number;
  readonly granted: number;
  readonly used: number;
  readonly ownerLimit: number;
  readonly ownerUsed: number;
  readonly askedAt: number;
};

const LEASE_COLUMNS =
  "accountId, resource, reset, granted, used, ownerLimit, ownerUsed, askedAt";

function selectRateLease(
  sql: SqlStorage,
  accountId: number,
  resource: string,
): RateLeaseVal | undefined {
  return sql
    .exec<RateLeaseVal>(
      "SELECT " +
        LEASE_COLUMNS +
        " FROM RateLease WHERE accountId = ? AND resource = ?",
      accountId,
      resource,
    )
    .toArray()[0];
}

function upsertRateLease(sql: SqlStorage, lease: RateLeaseVal): RateLeaseVal {
  return sql
    .exec<RateLeaseVal>(
      "INSERT INTO RateLease (" +
        LEASE_COLUMNS +
        ") VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (accountId, resource) DO UPDATE SET " +
        "reset = excluded.reset, granted = excluded.granted, used = excluded.used, " +
        "ownerLimit = excluded.ownerLimit, ownerUsed = excluded.ownerUsed, askedAt = excluded.askedAt " +
        "RETURNING " +
        LEASE_COLUMNS,
      lease.accountId,
      lease.resource,
      lease.reset,
      lease.granted,
      lease.used,
      lease.ownerLimit,
      lease.ownerUsed,
      lease.askedAt,
    )
    .one();
}

export type { RateLeaseVal as LeaseVal };
export {
  rateLimitMigrations as migrations,
  selectRateBucket as selectBucket,
  upsertRateBucket as upsertBucket,
  pruneRateWrites as pruneWrites,
  countRateWrites as countWrites,
  insertRateWrite as insertWrite,
  selectRateCap as selectCap,
  upsertRateCap as upsertCap,
  deleteRateCap as deleteCap,
  selectRateLease as selectLease,
  upsertRateLease as upsertLease,
};
