// The objects aspect's SQL: made objects nothing else keeps yet, and the mark of their expiry pass.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../migrations/objects/0001-made-objects.sql";
import migration0002 from "../../migrations/objects/0002-roots-log.sql";
import type { Migration } from "@githost/lib/migrate";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Repo from "../repo/repo.ts";
import { MADE_KEPT_MS, type Made } from "./objects.ts";

const objectsMigrations: readonly Migration[] = [
  {
    aspect: "objects",
    version: 1,
    name: "made-objects",
    sql: migration0001,
  },
  { aspect: "objects", version: 2, name: "roots-log", sql: migration0002 },
];

/** Rows one expiry pass takes. */
const EXPIRE_PAGE = 10_000;

/** What making objects stored that nothing keeps yet. */
interface Unused {
  readonly objects: number;
  readonly bytes: number;
}

function selectUnused(sql: SqlStorage): Unused {
  return sql
    .exec<{ objects: number; bytes: number }>(
      "SELECT COALESCE(SUM(objects), 0) AS objects, COALESCE(SUM(bytes), 0) AS bytes FROM made_objects",
    )
    .one();
}

/** The made objects among `oids` (a JSON array, at most a few hundred), with their kinds. */
function selectMadeAt(
  sql: SqlStorage,
  oids: string,
): { readonly oid: string; readonly kind: string }[] {
  return sql
    .exec<{ oid: string; kind: string }>(
      "SELECT oid, kind FROM made_objects WHERE oid IN (SELECT value FROM json_each(?)) ORDER BY oid",
      oids,
    )
    .toArray();
}

function isMade(sql: SqlStorage, oid: Repo.Oid): boolean {
  return (
    sql.exec("SELECT 1 FROM made_objects WHERE oid = ?", oid).toArray().length >
    0
  );
}

/** Which of `oids` were made here, in one statement. */
function selectMade(sql: SqlStorage, oids: readonly Repo.Oid[]): Set<Repo.Oid> {
  if (oids.length === 0) return new Set();
  return new Set(
    sql
      .exec<{ oid: string }>(
        "SELECT oid FROM made_objects WHERE oid IN (SELECT value FROM json_each(?))",
        JSON.stringify(oids),
      )
      .toArray()
      .map((r) => r.oid),
  );
}

/** The newest made commits, at most `limit`: tips of this repository's history beside its refs. */
function selectCommits(sql: SqlStorage, limit: number): Repo.Oid[] {
  return sql
    .exec<{ oid: string }>(
      "SELECT oid FROM made_objects WHERE kind = 'commit' ORDER BY at DESC LIMIT ?",
      limit,
    )
    .toArray()
    .map((r) => r.oid);
}

/**
 * Keep `made` until MADE_KEPT_MS from now. It holds what it names, so their rows go and their sums
 * become its own: a blob, its tree and their commit are one row, the commit's.
 */
function keepMade(
  sql: SqlStorage,
  made: Pick<Made, "oid" | "kind"> & Unused,
  names: readonly Repo.Oid[],
  now: number,
): void {
  const taken = sql
    .exec<{ objects: number; bytes: number }>(
      "DELETE FROM made_objects WHERE oid IN (SELECT value FROM json_each(?)) RETURNING objects, bytes",
      JSON.stringify(names),
    )
    .toArray();
  sql.exec(
    "INSERT INTO made_objects (oid, kind, at, objects, bytes) VALUES (?, ?, ?, ?, ?) " +
      "ON CONFLICT (oid) DO UPDATE SET at = excluded.at, objects = objects + excluded.objects - 1, bytes = bytes + excluded.bytes",
    made.oid,
    made.kind,
    now,
    // At least the one: a row is a root, whatever it stored.
    taken.reduce((n, r) => n + r.objects, Math.max(1, made.objects)),
    taken.reduce((n, r) => n + r.bytes, made.bytes),
  );
  const due = now + MADE_KEPT_MS;
  if (
    sql.exec("INSERT OR IGNORE INTO made_expiry (id, due) VALUES (1, ?)", due)
      .rowsWritten > 0
  )
    enqueueExpiry(sql, due);
}

/** Refs landed on `oids`: they keep them now. */
function forgetMade(sql: SqlStorage, oids: readonly Repo.Oid[]): void {
  sql.exec(
    "DELETE FROM made_objects WHERE oid IN (SELECT value FROM json_each(?))",
    JSON.stringify(oids),
  );
}

function enqueueExpiry(sql: SqlStorage, due: number): void {
  QueueSql.enqueue(
    sql,
    { type: "objects/expire" },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: due },
  );
}

/**
 * Forget what was made more than MADE_KEPT_MS ago, a page at a time, and arm the pass for the oldest
 * left (or disarm it). → how many went: what only they held is reclaim's.
 */
function expireMade(sql: SqlStorage, now: number): number {
  const expired = sql
    .exec(
      "DELETE FROM made_objects WHERE oid IN (SELECT oid FROM made_objects WHERE at <= ? ORDER BY at LIMIT ?) RETURNING oid",
      now - MADE_KEPT_MS,
      EXPIRE_PAGE,
    )
    .toArray().length;
  const [oldest] = sql
    .exec<{ at: number }>("SELECT at FROM made_objects ORDER BY at LIMIT 1")
    .toArray();
  if (oldest === undefined) sql.exec("DELETE FROM made_expiry");
  else {
    const due = Math.max(now, oldest.at + MADE_KEPT_MS);
    sql.exec("UPDATE made_expiry SET due = ?", due);
    enqueueExpiry(sql, due);
  }
  return expired;
}

/** Reclaim's roots (packs/reclaim-ops.ts ROOT_QUERIES). */
const ROOTS: readonly string[] = ["SELECT rowid AS k, oid FROM made_objects"];

export type { Unused };
export {
  objectsMigrations as migrations,
  ROOTS,
  expireMade as expire,
  forgetMade as forget,
  selectMadeAt,
  isMade,
  selectMade,
  keepMade as keep,
  selectCommits,
  selectUnused,
};
