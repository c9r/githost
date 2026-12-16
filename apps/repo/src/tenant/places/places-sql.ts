// The places aspect's tables (migrations/places/), and the only code that reads or writes them. Each
// statement names its kind, so jobs and sessions never count against each other.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../../migrations/places/0001-places.sql";
import migration0002 from "../../../migrations/places/0002-containers.sql";
import type { Migration } from "@githost/lib/migrate";
import type * as Places from "./places.ts";

const migrations: readonly Migration[] = [
  { aspect: "places", version: 1, name: "places", sql: migration0001 },
  { aspect: "places", version: 2, name: "containers", sql: migration0002 },
];

/** The operator's numbers for `kind`, each null while it's the default. */
function selectLimit(
  sql: SqlStorage,
  kind: Places.Kind,
): { readonly places: number | null; readonly hours: number | null } {
  return (
    sql
      .exec<{ places: number | null; hours: number | null }>(
        "SELECT places, hours FROM place_limits WHERE kind = ?",
        kind,
      )
      .toArray()[0] ?? { places: null, hours: null }
  );
}

/** Sets what `set` gives (undefined leaves it); a row with both back at the default goes. */
function putLimit(sql: SqlStorage, set: Places.Set): void {
  const was = selectLimit(sql, set.kind);
  const places = set.places === undefined ? was.places : set.places;
  const hours = set.hours === undefined ? was.hours : set.hours;
  if (places === null && hours === null)
    sql.exec("DELETE FROM place_limits WHERE kind = ?", set.kind);
  else
    sql.exec(
      "INSERT INTO place_limits (kind, places, hours) VALUES (?, ?, ?) " +
        "ON CONFLICT (kind) DO UPDATE SET places = excluded.places, hours = excluded.hours",
      set.kind,
      places,
      hours,
    );
}

/** Add `ms` held to `kind`'s use on `day`, and drop days before the one before it. */
function addUse(
  sql: SqlStorage,
  kind: Places.Kind,
  day: number,
  ms: number,
): void {
  if (ms <= 0) return;
  sql.exec(
    "INSERT INTO place_use (kind, day, ms) VALUES (?, ?, ?) " +
      "ON CONFLICT (kind, day) DO UPDATE SET ms = ms + excluded.ms",
    kind,
    day,
    ms,
  );
  sql.exec("DELETE FROM place_use WHERE kind = ? AND day < ?", kind, day - 1);
}

/** The ms `kind`'s places were held on `day`. */
function selectUse(sql: SqlStorage, kind: Places.Kind, day: number): number {
  return (
    sql
      .exec<{ ms: number }>(
        "SELECT ms FROM place_use WHERE kind = ? AND day = ?",
        kind,
        day,
      )
      .toArray()[0]?.ms ?? 0
  );
}

/**
 * Places nobody renewed in time go, and how long they were held since their last renewal, together:
 * a place's last renewal was `lease` before its `until`, and it's taken to have run to its end.
 */
function dropLapsed(
  sql: SqlStorage,
  kind: Places.Kind,
  now: number,
  lease: number,
): number {
  return sql
    .exec<{ ms: number }>(
      "DELETE FROM places WHERE kind = ? AND until <= ? RETURNING ? AS ms",
      kind,
      now,
      lease,
    )
    .toArray()
    .reduce((sum, r) => sum + r.ms, 0);
}

/** Each of `holder`'s places with when it runs out. */
function selectHeldUntil(
  sql: SqlStorage,
  kind: Places.Kind,
  holder: string,
): { readonly name: string; readonly until: number }[] {
  return sql
    .exec<{ name: string; until: number }>(
      "SELECT name, until FROM places WHERE kind = ? AND holder = ?",
      kind,
      holder,
    )
    .toArray();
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
  addUse,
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
  selectHeldUntil,
  selectLimit,
  selectUse,
  selectWait,
  takeUntold,
  wantedBefore,
};
