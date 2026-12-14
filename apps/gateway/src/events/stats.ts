// How much reached this principal, by the hour (program project/notify: "not overwhelmed").
// DO-local counters in the Inbox, written where things happen and never with a subrequest:
// - notify-core's settle: `delivery:inbox` and `lines:inbox` when a slot rings (one line: one
//   subject), `nil` when a slot settles to nothing, `fold` when a change folds into an unread
//   thread without ringing; its take: `delivery:plugin` and `lines:plugin` (the delivery's lines);
// - the push pass (events/channels.ts): `delivery:push` and `lines:push` for each push a device
//   was sent (a summary's lines are its subjects).
// An admin reads them (GET /api/v3/admin/users/:login/notification-stats); scripts/notify-stats.ts
// reports the medians across an instance.
import type { SqlStorage } from "@cloudflare/workers-types";

/** How many hours of counters are kept: a week. */
export const STATS_HOURS = 168;

const HOUR_MS = 3_600_000;

export type Channel = "inbox" | "push" | "plugin";
export type Counted =
  | `delivery:${Channel}`
  | `lines:${Channel}`
  | "nil"
  | "fold";

/** Add `n` to this hour's `what`; forget hours past the week. Two indexed writes. */
export function count(
  sql: SqlStorage,
  what: Counted,
  n: number,
  now: number,
): void {
  if (n <= 0) return;
  const hour = Math.floor(now / HOUR_MS);
  sql.exec(
    "INSERT INTO stats (hour, what, n) VALUES (?, ?, ?) ON CONFLICT (hour, what) DO UPDATE SET n = n + excluded.n",
    hour,
    what,
    n,
  );
  sql.exec("DELETE FROM stats WHERE hour <= ?", hour - STATS_HOURS);
}

/** One hour's counters: the hour's start, and each count by its name. */
export interface StatsHour {
  hour: number;
  /** By name: `delivery:push`, `lines:push`, `nil`, … (only those counted that hour). */
  counts: Record<string, number>;
}

/** The last `hours` hours that counted anything, oldest first (at most STATS_HOURS). */
export function readStats(
  sql: SqlStorage,
  hours: number,
  now: number,
): StatsHour[] {
  const from =
    Math.floor(now / HOUR_MS) - Math.min(Math.max(hours, 1), STATS_HOURS) + 1;
  const out = new Map<number, StatsHour>();
  for (const r of sql
    .exec<{ hour: number; what: string; n: number }>(
      "SELECT hour, what, n FROM stats WHERE hour >= ? ORDER BY hour, what",
      from,
    )
    .toArray()) {
    const h = out.get(r.hour) ?? { hour: r.hour * HOUR_MS, counts: {} };
    h.counts[r.what] = r.n;
    out.set(r.hour, h);
  }
  return [...out.values()];
}
