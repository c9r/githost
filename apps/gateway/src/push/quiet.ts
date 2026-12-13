// Quiet hours: a device's local window when nothing is pushed to it. A push that settles inside
// the window waits in the queue until it ends (one per subject, so the morning brings the net
// state, not the night's history; past the per-device cap, one summary).

import type { Quiet } from "./channel";

const formats = new Map<string, Intl.DateTimeFormat>();

/** Minutes after local midnight at `now` in `zone` (UTC if the zone is unknown). */
export function localMinutes(now: number, zone: string): number {
  let f = formats.get(zone);
  if (f === undefined) {
    try {
      f = new Intl.DateTimeFormat("en-US", {
        timeZone: zone,
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      });
    } catch {
      f = new Intl.DateTimeFormat("en-US", {
        timeZone: "UTC",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      });
    }
    formats.set(zone, f);
  }
  let h = 0;
  let m = 0;
  for (const p of f.formatToParts(now)) {
    if (p.type === "hour") h = Number(p.value);
    else if (p.type === "minute") m = Number(p.value);
  }
  return (h % 24) * 60 + m;
}

/** A zone name this runtime knows. */
export function zoneKnown(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/**
 * If `now` is inside the device's quiet hours, when they end (to the minute; across a DST change
 * the end can be an hour off, which only moves a held push by that hour); else undefined.
 */
export function quietUntil(
  q: Quiet | undefined,
  now: number,
): number | undefined {
  if (q === undefined || q.start === q.end) return undefined;
  const m = localMinutes(now, q.zone);
  const inside =
    q.start < q.end ? m >= q.start && m < q.end : m >= q.start || m < q.end;
  if (!inside) return undefined;
  const left = (q.end - m + 1440) % 1440;
  const startOfMinute = now - (now % 60_000);
  return startOfMinute + left * 60_000;
}
