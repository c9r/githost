// The push aspect's tables (devices, push_queue, viewing, stats, push_state). Only this module
// writes them; slots' settle calls `queue` and `count`, mutes calls `dropKey` and `dropRepo`.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../../migrations/push/0001-push.sql";
import migration0002 from "../../../migrations/push/0002-stats-counts.sql";
import type { Migration } from "@githost/lib/migrate";
import type { Push, PushAddress } from "../inbox-context.ts";
import type { MarkSpec } from "../inbox-marks.ts";
import type * as Inbox from "../inbox.ts";

const pushMigrations: readonly Migration[] = [
  { aspect: "push", version: 1, name: "push", sql: migration0001 },
  { aspect: "push", version: 2, name: "stats-counts", sql: migration0002 },
];

/** push/drain's mark. */
const DRAIN_MARK: MarkSpec = { table: "push_state", column: "drain_at" };

/** Hours of counters kept: a week. */
const STATS_HOURS = 168;
const HOUR_MS = 3_600_000;

// ---- devices ----

type DeviceRow = {
  readonly deviceId: string;
  readonly endpoint: string;
  readonly p256dh: string;
  readonly auth: string;
  readonly name: string;
  readonly quietStart: number | null;
  readonly quietEnd: number | null;
  readonly quietZone: string | null;
  readonly createdAt: number;
  readonly lastUsedAt: number | null;
};

const DEVICE_COLUMNS =
  "device_id AS deviceId, endpoint, p256dh, auth, name, quiet_start AS quietStart, " +
  "quiet_end AS quietEnd, quiet_zone AS quietZone, created_at AS createdAt, last_used_at AS lastUsedAt";

/** A device as the Inbox holds it: the contract's Device, and the address it's reached at. */
interface StoredDevice {
  readonly device: Inbox.Device;
  readonly address: PushAddress;
}

/** The push service's host, for the reader; never the endpoint. */
function hostOf(endpoint: string): string {
  try {
    return new URL(endpoint).host;
  } catch {
    return "";
  }
}

function deviceOf(r: DeviceRow): StoredDevice {
  const quiet: Inbox.Quiet | null =
    r.quietStart === null || r.quietEnd === null || r.quietZone === null
      ? null
      : { start: r.quietStart, end: r.quietEnd, zone: r.quietZone };
  return {
    device: {
      deviceId: r.deviceId,
      name: r.name,
      channel: "webpush",
      pushService: hostOf(r.endpoint),
      quiet,
      createdAt: r.createdAt,
      lastUsedAt: r.lastUsedAt,
    },
    address: { endpoint: r.endpoint, p256dh: r.p256dh, auth: r.auth },
  };
}

function listDevices(sql: SqlStorage): StoredDevice[] {
  return sql
    .exec<DeviceRow>(
      "SELECT " +
        DEVICE_COLUMNS +
        " FROM devices ORDER BY created_at, device_id",
    )
    .toArray()
    .map(deviceOf);
}

function selectDevice(
  sql: SqlStorage,
  deviceId: string,
): StoredDevice | undefined {
  const r = sql
    .exec<DeviceRow>(
      "SELECT " + DEVICE_COLUMNS + " FROM devices WHERE device_id = ?",
      deviceId,
    )
    .toArray()[0];
  return r === undefined ? undefined : deviceOf(r);
}

function selectDeviceByEndpoint(
  sql: SqlStorage,
  endpoint: string,
): StoredDevice | undefined {
  const r = sql
    .exec<DeviceRow>(
      "SELECT " + DEVICE_COLUMNS + " FROM devices WHERE endpoint = ?",
      endpoint,
    )
    .toArray()[0];
  return r === undefined ? undefined : deviceOf(r);
}

function countDevices(sql: SqlStorage): number {
  return sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM devices").one().n;
}

/** Write a device whole (insert, or replace the row with this id). */
function upsertDevice(
  sql: SqlStorage,
  d: {
    readonly deviceId: string;
    readonly address: PushAddress;
    readonly name: string;
    readonly quiet: Inbox.Quiet | null;
    readonly createdAt: number;
    readonly lastUsedAt: number | null;
  },
): StoredDevice {
  return deviceOf(
    sql
      .exec<DeviceRow>(
        "INSERT INTO devices (device_id, endpoint, p256dh, auth, name, quiet_start, quiet_end, quiet_zone, created_at, last_used_at) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (device_id) DO UPDATE SET endpoint = excluded.endpoint, " +
          "p256dh = excluded.p256dh, auth = excluded.auth, name = excluded.name, quiet_start = excluded.quiet_start, " +
          "quiet_end = excluded.quiet_end, quiet_zone = excluded.quiet_zone RETURNING " +
          DEVICE_COLUMNS,
        d.deviceId,
        d.address.endpoint,
        d.address.p256dh,
        d.address.auth,
        d.name,
        d.quiet?.start ?? null,
        d.quiet?.end ?? null,
        d.quiet?.zone ?? null,
        d.createdAt,
        d.lastUsedAt,
      )
      .one(),
  );
}

/** Remove a device and what was waiting for it. Whether there was one. */
function deleteDevice(sql: SqlStorage, deviceId: string): boolean {
  sql
    .exec("DELETE FROM push_queue WHERE device_id = ? RETURNING key", deviceId)
    .toArray();
  return (
    sql
      .exec(
        "DELETE FROM devices WHERE device_id = ? RETURNING device_id",
        deviceId,
      )
      .toArray().length > 0
  );
}

function touchDevice(sql: SqlStorage, deviceId: string, now: number): void {
  sql
    .exec(
      "UPDATE devices SET last_used_at = ? WHERE device_id = ? RETURNING device_id",
      now,
      deviceId,
    )
    .toArray();
}

/** What waited for the old quiet hours is judged again at the next drain. */
function requeueDevice(sql: SqlStorage, deviceId: string): void {
  sql
    .exec(
      "UPDATE push_queue SET due = 0 WHERE device_id = ? AND attempts = 0 RETURNING key",
      deviceId,
    )
    .toArray();
}

// ---- the queue ----

/** Rows a device's queue keeps; past it the oldest go (a summary would only count them). */
const QUEUE_PER_DEVICE = 50;

/** One row per device and subject, replacing the one waiting. */
function queuePush(
  sql: SqlStorage,
  deviceId: string,
  repoId: number | null,
  p: Push,
  due: number,
  expiresAt: number,
): void {
  sql
    .exec(
      "INSERT INTO push_queue (device_id, key, repo_id, thread_id, title, body, url, at, due, expires_at, attempts) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0) ON CONFLICT (device_id, key) DO UPDATE SET " +
        "thread_id = excluded.thread_id, title = excluded.title, body = excluded.body, url = excluded.url, " +
        "at = excluded.at, due = excluded.due, expires_at = excluded.expires_at, attempts = 0 RETURNING key",
      deviceId,
      p.key,
      repoId,
      p.threadId,
      p.title,
      p.body,
      p.url,
      p.at,
      due,
      expiresAt,
    )
    .toArray();
  sql
    .exec(
      "DELETE FROM push_queue WHERE device_id = ? AND key NOT IN (" +
        "SELECT key FROM push_queue WHERE device_id = ? ORDER BY due DESC, key DESC LIMIT ?) RETURNING key",
      deviceId,
      deviceId,
      QUEUE_PER_DEVICE,
    )
    .toArray();
}

/** A new mute covers these: what was queued never goes. */
function dropKey(sql: SqlStorage, key: string): void {
  sql.exec("DELETE FROM push_queue WHERE key = ? RETURNING key", key).toArray();
}

function dropRepo(sql: SqlStorage, repoId: number): void {
  sql
    .exec("DELETE FROM push_queue WHERE repo_id = ? RETURNING key", repoId)
    .toArray();
}

/** The pushes waiting for a subject say what its line says now (an edit, a delete): when they go doesn't move. */
function rewritePushes(sql: SqlStorage, p: Push): void {
  sql
    .exec(
      "UPDATE push_queue SET title = ?, body = ? WHERE key = ? AND thread_id = ? RETURNING key",
      p.title,
      p.body,
      p.key,
      p.threadId,
    )
    .toArray();
}

/**
 * The drain's own guards: muted since queued (by any path), its owner looking at the thread, read
 * or done since it settled, or past its expiry. None of them is sent.
 */
function dropStale(sql: SqlStorage, now: number): void {
  sql
    .exec(
      "DELETE FROM push_queue WHERE expires_at <= ? OR EXISTS (SELECT 1 FROM mutes m WHERE " +
        "(m.until IS NULL OR m.until > ?) AND ((m.kind = 'repo' AND m.target = CAST(push_queue.repo_id AS TEXT)) " +
        "OR (m.kind IN ('thread', 'subject') AND m.target = push_queue.key))) " +
        "OR thread_id IN (SELECT thread_id FROM viewing WHERE until > ?) " +
        "OR (thread_id > 0 AND thread_id IN (SELECT thread_id FROM threads WHERE unread = 0 OR done = 1)) " +
        "RETURNING key",
      now,
      now,
      now,
    )
    .toArray();
}

/** Devices with pushes due by `now`, earliest first, at most `limit`, and how many each. */
function readyDevices(
  sql: SqlStorage,
  now: number,
  limit: number,
): { readonly deviceId: string; readonly n: number }[] {
  return sql
    .exec<{ deviceId: string; n: number }>(
      "SELECT device_id AS deviceId, COUNT(*) AS n FROM push_queue WHERE due <= ? " +
        "GROUP BY device_id ORDER BY MIN(due), device_id LIMIT ?",
      now,
      limit,
    )
    .toArray();
}

type QueuedRow = {
  readonly key: string;
  readonly threadId: number;
  readonly title: string;
  readonly body: string;
  readonly url: string;
  readonly at: number;
  readonly attempts: number;
};

/** A device's due pushes, oldest first (newest first for a summary's titles), at most `limit`. */
function duePushes(
  sql: SqlStorage,
  deviceId: string,
  now: number,
  limit: number,
  newest: boolean,
): QueuedRow[] {
  return sql
    .exec<QueuedRow>(
      "SELECT key, thread_id AS threadId, title, body, url, at, attempts FROM push_queue " +
        "WHERE device_id = ? AND due <= ? ORDER BY " +
        (newest ? "due DESC, key DESC" : "due, key") +
        " LIMIT ?",
      deviceId,
      now,
      limit,
    )
    .toArray();
}

/** Hold a device's due pushes until its quiet hours end. */
function holdDevice(
  sql: SqlStorage,
  deviceId: string,
  now: number,
  until: number,
): void {
  sql
    .exec(
      "UPDATE push_queue SET due = ? WHERE device_id = ? AND due <= ? RETURNING key",
      until,
      deviceId,
      now,
    )
    .toArray();
}

/** Sent or refused: these rows go (one key, or every due row for a summary). */
function deletePushes(
  sql: SqlStorage,
  deviceId: string,
  key: string | null,
  now: number,
): void {
  sql
    .exec(
      "DELETE FROM push_queue WHERE device_id = ? AND (? IS NULL OR key = ?) AND (? IS NOT NULL OR due <= ?) RETURNING key",
      deviceId,
      key,
      key,
      key,
      now,
    )
    .toArray();
}

/** A push service asked to wait: the rows try again at `due`, or go after `maxAttempts`. */
function retryPushes(
  sql: SqlStorage,
  deviceId: string,
  key: string | null,
  now: number,
  due: number,
  maxAttempts: number,
): void {
  const where =
    "device_id = ? AND (? IS NULL OR key = ?) AND (? IS NOT NULL OR due <= ?)";
  sql
    .exec(
      "DELETE FROM push_queue WHERE " +
        where +
        " AND attempts + 1 >= ? RETURNING key",
      deviceId,
      key,
      key,
      key,
      now,
      maxAttempts,
    )
    .toArray();
  sql
    .exec(
      "UPDATE push_queue SET attempts = attempts + 1, due = ? WHERE " +
        where +
        " RETURNING key",
      due,
      deviceId,
      key,
      key,
      key,
      now,
    )
    .toArray();
}

function nextPushDue(sql: SqlStorage): number | null {
  return sql
    .exec<{ due: number | null }>("SELECT MIN(due) AS due FROM push_queue")
    .one().due;
}

// ---- presence ----

/** The principal looks at a thread until `until`; rows past their end go. */
function markViewing(
  sql: SqlStorage,
  threadId: number,
  until: number,
  now: number,
): void {
  sql
    .exec("DELETE FROM viewing WHERE until <= ? RETURNING thread_id", now)
    .toArray();
  sql
    .exec(
      "INSERT INTO viewing (thread_id, until) VALUES (?, ?) ON CONFLICT (thread_id) DO UPDATE SET until = excluded.until RETURNING thread_id",
      threadId,
      until,
    )
    .toArray();
}

/** The principal looks at nothing now. */
function clearViewing(sql: SqlStorage): void {
  sql.exec("DELETE FROM viewing RETURNING thread_id").toArray();
}

// ---- stats ----

/**
 * An hour's counters: `delivered`, a slot that rang in the Inbox (one subject); `pushes`, a push
 * sent to a device, and `pushed`, the subjects it carried; `takes`, a session's take of a delivery,
 * and `taken`, its subjects; `nil`, a slot that settled to nothing; `fold`, a change folded into
 * an unread thread without ringing.
 */
type Counter =
  | "delivered"
  | "pushed"
  | "pushes"
  | "taken"
  | "takes"
  | "nil"
  | "fold";

/** Add `n` to this hour's counter; forget hours past the week. `what` is a constant. */
function countStat(
  sql: SqlStorage,
  what: Counter,
  n: number,
  now: number,
): void {
  if (n <= 0) return;
  const hour = Math.floor(now / HOUR_MS);
  sql
    .exec(
      "INSERT INTO stats (hour, " +
        what +
        ") VALUES (?, ?) ON CONFLICT (hour) DO UPDATE SET " +
        what +
        " = " +
        what +
        " + excluded." +
        what +
        " RETURNING hour",
      hour,
      n,
    )
    .toArray();
  sql
    .exec(
      "DELETE FROM stats WHERE hour <= ? RETURNING hour",
      hour - STATS_HOURS,
    )
    .toArray();
}

/**
 * The last `hours` hours (1 to STATS_HOURS) that counted anything, oldest first; `hour` is the
 * hour's start.
 */
function readStats(
  sql: SqlStorage,
  hours: number,
  now: number,
): Inbox.StatsHour[] {
  const from =
    Math.floor(now / HOUR_MS) - Math.min(Math.max(hours, 1), STATS_HOURS) + 1;
  return sql
    .exec<Inbox.StatsHour & Record<string, number>>(
      "SELECT hour * ? AS hour, delivered, pushed, pushes, taken, takes, nil, fold FROM stats WHERE hour >= ? ORDER BY hour",
      HOUR_MS,
      from,
    )
    .toArray()
    .map((r) => ({
      hour: r.hour,
      delivered: r.delivered,
      pushed: r.pushed,
      pushes: r.pushes,
      taken: r.taken,
      takes: r.takes,
      nil: r.nil,
      fold: r.fold,
    }));
}

export type { Counter, QueuedRow, StoredDevice };
export { STATS_HOURS };
export {
  DRAIN_MARK,
  clearViewing,
  countDevices,
  countStat as count,
  deleteDevice,
  deletePushes,
  dropKey,
  dropRepo,
  dropStale,
  duePushes,
  holdDevice,
  listDevices,
  markViewing,
  nextPushDue,
  pushMigrations as migrations,
  queuePush,
  readStats,
  readyDevices,
  requeueDevice,
  retryPushes,
  rewritePushes,
  selectDevice,
  selectDeviceByEndpoint,
  touchDevice,
  upsertDevice,
};
