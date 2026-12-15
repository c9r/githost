// Quiet hours (the gateway's push/quiet.ts): a device's local window when nothing is pushed to it.
// A push that settles inside it waits in the queue until it ends.
import type * as Inbox from "../inbox.ts";

const formats = new Map<string, Intl.DateTimeFormat>();

function formatFor(zone: string): Intl.DateTimeFormat {
  const known = formats.get(zone);
  if (known !== undefined) return known;
  const options: Intl.DateTimeFormatOptions = {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  };
  let f: Intl.DateTimeFormat;
  try {
    f = new Intl.DateTimeFormat("en-US", { ...options, timeZone: zone });
  } catch {
    f = new Intl.DateTimeFormat("en-US", { ...options, timeZone: "UTC" });
  }
  formats.set(zone, f);
  return f;
}

/** Minutes after local midnight at `now` in `zone` (UTC if the zone is unknown). */
function localMinutes(now: number, zone: string): number {
  let h = 0;
  let m = 0;
  for (const p of formatFor(zone).formatToParts(now)) {
    if (p.type === "hour") h = Number(p.value);
    else if (p.type === "minute") m = Number(p.value);
  }
  return (h % 24) * 60 + m;
}

/** A zone name this runtime knows. */
function zoneKnown(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/**
 * If `now` is inside the quiet hours, when they end (to the minute; across a DST change the end can
 * be an hour off, which only moves a held push by that hour); else undefined.
 */
function quietUntil(q: Inbox.Quiet | null, now: number): number | undefined {
  if (q === null || q.start === q.end) return undefined;
  const m = localMinutes(now, q.zone);
  const inside =
    q.start < q.end ? m >= q.start && m < q.end : m >= q.start || m < q.end;
  if (!inside) return undefined;
  const left = (q.end - m + 1440) % 1440;
  return now - (now % 60_000) + left * 60_000;
}

export { localMinutes, quietUntil, zoneKnown };
