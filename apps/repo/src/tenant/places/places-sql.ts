// The places aspect's tables (migrations/places/), and the only code that reads or writes them. Each
// statement names its kind, so jobs and sessions never count against each other.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../../migrations/places/0001-places.sql";
import type { Migration } from "@githost/lib/migrate";
import type * as Places from "./places.ts";

const migrations: readonly Migration[] = [
  { aspect: "places", version: 1, name: "places", sql: migration0001 },
];

/** The operator's number for `kind`; undefined while it's the default. */
function selectLimit(sql: SqlStorage, kind: Places.Kind): number | undefined {
  return sql
    .exec<{ places: number }>(
      "SELECT places FROM place_limits WHERE kind = ?",
      kind,
    )
    .toArray()[0]?.places;
}

function putLimit(sql: SqlStorage, set: Places.Set): void {
  if (set.places === null)
    sql.exec("DELETE FROM place_limits WHERE kind = ?", set.kind);
  else
    sql.exec(
      "INSERT INTO place_limits (kind, places) VALUES (?, ?) " +
        "ON CONFLICT (kind) DO UPDATE SET places = excluded.places",
      set.kind,
      set.places,
    );
}

/** Places nobody renewed in time go. */
function dropLapsed(sql: SqlStorage, kind: Places.Kind, now: number): void {
  sql.exec("DELETE FROM places WHERE kind = ? AND until <= ?", kind, now);
}

/** The names `holder` has places for. */
function selectHeld(
  sql: SqlStorage,
  kind: Places.Kind,
  holder: string,
): string[] {
  return sql
    .exec<{ name: string }>(
      "SELECT name FROM places WHERE kind = ? AND holder = ?",
      kind,
      holder,
    )
    .toArray()
    .map((r) => r.name);
}

/** The holder's places become exactly `names`, each until `until`. One statement each way, however many. */
function putHeld(
  sql: SqlStorage,
  kind: Places.Kind,
  holder: string,
  names: readonly string[],
  until: number,
): void {
  const list = JSON.stringify(names);
  sql.exec(
    "DELETE FROM places WHERE kind = ? AND holder = ? AND name NOT IN (SELECT value FROM json_each(?))",
    kind,
    holder,
    list,
  );
  sql.exec(
    "INSERT INTO places (kind, holder, name, until) SELECT ?, ?, value, ? FROM json_each(?) WHERE true " +
      "ON CONFLICT (kind, holder, name) DO UPDATE SET until = excluded.until",
    kind,
    holder,
    until,
    list,
  );
}

/** How many have a place, `except` holder's left out. */
function countTaken(
  sql: SqlStorage,
  kind: Places.Kind,
  except: string | null,
): number {
  return sql
    .exec<{ n: number }>(
      "SELECT COUNT(*) AS n FROM places WHERE kind = ? AND holder IS NOT ?",
      kind,
      except,
    )
    .one().n;
}

function selectWait(
  sql: SqlStorage,
  kind: Places.Kind,
  holder: string,
): { readonly since: number } | undefined {
  return sql
    .exec<{ since: number }>(
      "SELECT since FROM place_waits WHERE kind = ? AND holder = ?",
      kind,
      holder,
    )
    .toArray()[0];
}

interface PlaceWait {
  readonly kind: Places.Kind;
  readonly holder: string;
  readonly wanted: number;
  readonly since: number;
  readonly askedAt: number;
}

function putWait(sql: SqlStorage, w: PlaceWait): void {
  sql.exec(
    "INSERT INTO place_waits (kind, holder, wanted, since, asked_at, told_at) VALUES (?, ?, ?, ?, ?, NULL) " +
      "ON CONFLICT (kind, holder) DO UPDATE SET wanted = excluded.wanted, since = excluded.since, " +
      "asked_at = excluded.asked_at, told_at = NULL",
    w.kind,
    w.holder,
    w.wanted,
    w.since,
    w.askedAt,
  );
}

function dropWait(sql: SqlStorage, kind: Places.Kind, holder: string): void {
  sql.exec(
    "DELETE FROM place_waits WHERE kind = ? AND holder = ?",
    kind,
    holder,
  );
}

/** Waits not asked about since `before`: whoever it was is gone. */
function dropQuiet(sql: SqlStorage, kind: Places.Kind, before: number): void {
  sql.exec(
    "DELETE FROM place_waits WHERE kind = ? AND asked_at <= ?",
    kind,
    before,
  );
}

/** Still in line: not told yet, or told so lately that its ask may be on its way (told after `told`). */
const IN_LINE = "(told_at IS NULL OR told_at > ?)";

/** How many places those who have waited since before `since` want, `holder` left out. */
function wantedBefore(
  sql: SqlStorage,
  p: {
    readonly kind: Places.Kind;
    readonly holder: string;
    readonly since: number;
    readonly told: number;
  },
): number {
  return sql
    .exec<{ n: number }>(
      "SELECT COALESCE(SUM(wanted), 0) AS n FROM place_waits WHERE kind = ? AND holder != ? AND since < ? AND " +
        IN_LINE,
      p.kind,
      p.holder,
      p.since,
      p.told,
    )
    .one().n;
}

/** The `most` holders that have waited longest and weren't told since they asked, `except` left out, marked told. */
function takeUntold(
  sql: SqlStorage,
  kind: Places.Kind,
  most: number,
  except: string | null,
  now: number,
): string[] {
  return sql
    .exec<{ holder: string }>(
      "UPDATE place_waits SET told_at = ? WHERE kind = ? AND holder IN (SELECT holder FROM place_waits " +
        "WHERE kind = ? AND told_at IS NULL AND holder IS NOT ? ORDER BY since, holder LIMIT ?) RETURNING holder",
      now,
      kind,
      kind,
      except,
      most,
    )
    .toArray()
    .map((r) => r.holder);
}

/** How many wait, every holder's together. */
function countWaiting(sql: SqlStorage, kind: Places.Kind): number {
  return sql
    .exec<{ n: number }>(
      "SELECT COALESCE(SUM(wanted), 0) AS n FROM place_waits WHERE kind = ?",
      kind,
    )
    .one().n;
}

export type { PlaceWait as Wait };
export {
  countTaken,
  countWaiting,
  dropLapsed,
  dropQuiet,
  dropWait,
  migrations,
  putHeld,
  putLimit,
  putWait,
  selectHeld,
  selectLimit,
  selectWait,
  takeUntold,
  wantedBefore,
};
