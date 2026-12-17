// The boot aspect's one row: where a `container` runner's boot stands. Only this module writes it.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../../migrations/runner-queue/boot/0001-boot.sql";
import migration0002 from "../../../migrations/runner-queue/boot/0002-place.sql";
import type { Migration } from "@githost/lib/migrate";

const bootMigrations: readonly Migration[] = [
  { aspect: "boot", version: 1, name: "boot", sql: migration0001 },
  { aspect: "boot", version: 2, name: "place", sql: migration0002 },
];

type BootRow = {
  readonly askQueued: number;
  /** Since when a job has waited with nobody asking for work; null when none does. */
  readonly since: number | null;
  /** How many times the container was asked for since. */
  readonly asks: number;
  readonly lastError: string | null;
};

const COLUMNS = "ask_queued AS askQueued, since, asks, last_error AS lastError";

function selectBoot(sql: SqlStorage): BootRow {
  return (
    sql
      .exec<BootRow>("SELECT " + COLUMNS + " FROM boot WHERE k = 1")
      .toArray()[0] ?? { askQueued: 0, since: null, asks: 0, lastError: null }
  );
}

/** Set the ask's mark; whether it was unset (so the caller queues the one message). */
function markAsk(sql: SqlStorage): boolean {
  const before = selectBoot(sql).askQueued;
  sql
    .exec<BootRow>(
      "INSERT INTO boot (k, ask_queued) VALUES (1, 1) " +
        "ON CONFLICT (k) DO UPDATE SET ask_queued = 1 RETURNING " +
        COLUMNS,
    )
    .toArray();
  return before === 0;
}

function clearAsk(sql: SqlStorage): void {
  sql
    .exec<BootRow>(
      "UPDATE boot SET ask_queued = 0 WHERE k = 1 RETURNING " + COLUMNS,
    )
    .toArray();
}

/** The container is about to be asked for: counted, and the wait begun if it hadn't. */
function countAsk(sql: SqlStorage, now: number): BootRow {
  return sql
    .exec<BootRow>(
      "INSERT INTO boot (k, since, asks) VALUES (1, ?, 1) ON CONFLICT (k) DO UPDATE SET " +
        "since = coalesce(since, excluded.since), asks = asks + 1 RETURNING " +
        COLUMNS,
      now,
    )
    .one();
}

/** How the last ask went: null when the container is up and none before it failed. */
function recordAnswer(sql: SqlStorage, error: string | null): void {
  sql
    .exec<BootRow>(
      "UPDATE boot SET last_error = ? WHERE k = 1 RETURNING " + COLUMNS,
      error,
    )
    .toArray();
}

/** Nothing waits for the container any more: it asked for work, or there's none. */
function settle(sql: SqlStorage): void {
  sql
    .exec<BootRow>(
      "UPDATE boot SET since = NULL, asks = 0, last_error = NULL " +
        "WHERE k = 1 AND since IS NOT NULL RETURNING " +
        COLUMNS,
    )
    .toArray();
}

/** A wait for a place isn't a wait for the container: it starts again, so it's never given up on. */
function restartWait(sql: SqlStorage, now: number): void {
  sql
    .exec<BootRow>(
      "UPDATE boot SET since = ? WHERE k = 1 RETURNING " + COLUMNS,
      now,
    )
    .toArray();
}

/** Until when the container holds a place among its owner's agents running at once; null for none. */
function selectPlaceUntil(sql: SqlStorage): number | null {
  return (
    sql
      .exec<{ placeUntil: number | null }>(
        "SELECT place_until AS placeUntil FROM boot WHERE k = 1",
      )
      .toArray()[0]?.placeUntil ?? null
  );
}

function setPlaceUntil(sql: SqlStorage, until: number | null): void {
  sql
    .exec(
      "INSERT INTO boot (k, place_until) VALUES (1, ?) " +
        "ON CONFLICT (k) DO UPDATE SET place_until = excluded.place_until RETURNING k",
      until,
    )
    .toArray();
}

export type { BootRow as Row };
export {
  bootMigrations as migrations,
  clearAsk,
  countAsk,
  markAsk,
  recordAnswer,
  restartWait,
  selectBoot as select,
  selectPlaceUntil,
  setPlaceUntil,
  settle,
};
