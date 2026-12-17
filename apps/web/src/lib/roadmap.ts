/**
 * The roadmap's arithmetic (projects/design/roadmap-ux/DIRECTION.md on the program repository): days,
 * the window a zoom draws around a date, each item's span, the ruler, and the words for dates. Pure,
 * so the page and its tests share it. A day is a whole number: days since 1970-01-01, in UTC, because
 * the dates in the files are calendar dates with no time or zone.
 */
import type { Card } from "./record";

export type Zoom = "month" | "quarter" | "year";
export const ZOOMS: readonly Zoom[] = ["month", "quarter", "year"];

const MS = 86_400_000;
const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];
const MONTHS_LONG = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

export const isDate = (v: string | null | undefined): v is string =>
  typeof v === "string" &&
  /^\d{4}-\d{2}-\d{2}$/.test(v) &&
  !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) &&
  new Date(`${v}T00:00:00Z`).toISOString().startsWith(v);
export const dayOf = (iso: string): number =>
  Math.floor(Date.parse(`${iso}T00:00:00Z`) / MS);
export const isoOf = (d: number): string =>
  new Date(d * MS).toISOString().slice(0, 10);
const utc = (d: number) => new Date(d * MS);
/** Monday on or before `d` (ISO weeks). */
export const monday = (d: number): number => d - ((utc(d).getUTCDay() + 6) % 7);
const firstOfMonth = (d: number): number => {
  const t = utc(d);
  return Math.floor(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), 1) / MS);
};
const addMonths = (d: number, n: number): number => {
  const t = utc(d);
  const y = t.getUTCFullYear(),
    m = t.getUTCMonth() + n;
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return Math.floor(Date.UTC(y, m, Math.min(t.getUTCDate(), last)) / MS);
};

/**
 * Each zoom: pixels per day, and the window it draws (from a Monday some weeks before `at`, for a
 * fixed number of days), wider than a screen so it scrolls, with `at` opening a fifth of the way in.
 */
export const SCALE: Record<
  Zoom,
  { px: number; before: number; days: number; months: number }
> = {
  month: { px: 28, before: 5 * 7, days: 16 * 7, months: 1 },
  quarter: { px: 9, before: 12 * 7, days: 40 * 7, months: 3 },
  year: { px: 2.6, before: 20 * 7, days: 104 * 7, months: 12 },
};

export type Window = {
  start: number;
  days: number;
  end: number;
  px: number;
  at: number;
};
export function windowOf(zoom: Zoom, at: number): Window {
  const s = SCALE[zoom];
  const start = monday(at - s.before);
  return { start, days: s.days, end: start + s.days, px: s.px, at };
}

/** One step of ‹ or ›: a month, a quarter or a year from `at`. */
export const stepped = (zoom: Zoom, at: number, dir: 1 | -1): number =>
  addMonths(at, dir * SCALE[zoom].months);

/** Where an item falls: its first and last day (inclusive), and which ends are known. */
export type Span = {
  kind: "both" | "due" | "start";
  s: number;
  e: number;
  /** The start isn't written: the bar fades in (only `due`). */
  fadeIn: boolean;
  /** The end isn't written: the bar fades out (only `start`, open). */
  fadeOut: boolean;
};
/** An item's span, or null without either date. A `due` before `start` is read the other way round. */
export function spanOf(
  card: Pick<Card, "start" | "due">,
  today: number,
  open: boolean,
): Span | null {
  const s = isDate(card.start) ? dayOf(card.start) : null;
  const e = isDate(card.due) ? dayOf(card.due) : null;
  if (s !== null && e !== null)
    return {
      kind: "both",
      s: Math.min(s, e),
      e: Math.max(s, e),
      fadeIn: false,
      fadeOut: false,
    };
  if (e !== null)
    return { kind: "due", s: e - 6, e, fadeIn: true, fadeOut: false };
  if (s !== null)
    return open
      ? {
          kind: "start",
          s,
          e: Math.max(s, today) + 6,
          fadeIn: false,
          fadeOut: true,
        }
      : { kind: "start", s, e: s, fadeIn: false, fadeOut: false };
  return null;
}

/** "Dec 3", with the year when it isn't `thisYear`'s ("Jan 9, 2028"). */
export function dayLabel(d: number, thisYear?: number): string {
  const t = utc(d);
  const y = t.getUTCFullYear();
  return `${MONTHS[t.getUTCMonth()]} ${t.getUTCDate()}${thisYear !== undefined && y !== thisYear ? `, ${y}` : ""}`;
}
export const yearOf = (d: number): number => utc(d).getUTCFullYear();
/** "Dec 3 – Dec 21" (one year's), "Dec 3, 2026 – Jan 9, 2027" across years. */
export function rangeLabel(s: number, e: number, thisYear?: number): string {
  if (s === e) return dayLabel(s, thisYear);
  const across = yearOf(s) !== yearOf(e);
  return `${dayLabel(s, across ? -1 : thisYear)} – ${dayLabel(e, across ? -1 : thisYear)}`;
}
/** "1 day", "12 days", "3 weeks", "4 months" (inclusive of both ends). */
export function lengthLabel(days: number): string {
  if (days === 1) return "1 day";
  if (days < 15) return `${days} days`;
  if (days < 60) {
    const w = Math.round(days / 7);
    return `${w} weeks`;
  }
  const m = Math.round(days / 30.4);
  return `${m} months`;
}

/** The ruler: its upper band (months, or years at Year) and its ticks (Mondays, or months at Year). */
export type Ruler = {
  bands: { label: string; at: number; n: number }[];
  ticks: { label: string; at: number; major: boolean }[];
};
export function rulerOf(zoom: Zoom, w: Window): Ruler {
  const bands: Ruler["bands"] = [];
  const ticks: Ruler["ticks"] = [];
  if (zoom === "year") {
    for (let y = yearOf(w.start); ; y++) {
      const a = Math.max(w.start, Math.floor(Date.UTC(y, 0, 1) / MS));
      const b = Math.min(w.end, Math.floor(Date.UTC(y + 1, 0, 1) / MS));
      if (a >= w.end) break;
      bands.push({ label: String(y), at: a - w.start, n: b - a });
    }
    for (let d = firstOfMonth(w.start); d < w.end; d = addMonths(d, 1))
      if (d >= w.start)
        ticks.push({
          label: MONTHS[utc(d).getUTCMonth()]!,
          at: d - w.start,
          major: utc(d).getUTCMonth() === 0,
        });
    return { bands, ticks };
  }
  for (let d = firstOfMonth(w.start); d < w.end; d = addMonths(d, 1)) {
    const a = Math.max(w.start, d);
    const b = Math.min(w.end, addMonths(d, 1));
    const t = utc(d);
    bands.push({
      label: `${MONTHS_LONG[t.getUTCMonth()]} ${t.getUTCFullYear()}`,
      at: a - w.start,
      n: b - a,
    });
  }
  for (let d = monday(w.start); d < w.end; d += 7)
    if (d >= w.start)
      ticks.push({
        label: String(utc(d).getUTCDate()),
        at: d - w.start,
        major: false,
      });
  return { bands, ticks };
}

/** Month starts inside the window, as offsets: the body's month lines. */
export function monthLines(w: Window): number[] {
  const out: number[] = [];
  for (
    let d = addMonths(firstOfMonth(w.start), 1);
    d < w.end;
    d = addMonths(d, 1)
  )
    out.push(d - w.start);
  return out;
}

/** The phone's agenda: the month an item sits in, as "YYYY-MM", and that month's first and last day. */
export const monthKey = (d: number): string => isoOf(d).slice(0, 7);
export function monthSpan(key: string): {
  first: number;
  last: number;
  label: string;
} {
  const first = dayOf(`${key}-01`);
  const t = utc(first);
  return {
    first,
    last: addMonths(first, 1) - 1,
    label: `${MONTHS_LONG[t.getUTCMonth()]} ${t.getUTCFullYear()}`,
  };
}
export const firstOf = firstOfMonth;
