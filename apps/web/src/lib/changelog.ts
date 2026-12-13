// The changelog's days, their numbers and the page's totals, all derived from the entries at build
// time (pages/changelog.astro), so the page never states a number of its own.
import type { CollectionEntry } from "astro:content";

/** The day githost's first commit landed: day 1. */
export const BEGAN = "2026-12-09";
/** What the timeline ends with, under "Work on githost began". */
export const FIRST_COMMIT =
  "The first commit: an empty repository, and a battery of git clients to pass.";

export type Entry = CollectionEntry<"changelog">;
export interface Day {
  date: string;
  /** "Sunday" */
  weekday: string;
  /** "December 13" */
  label: string;
  /** Counted from BEGAN, which is day 1. */
  n: number;
  entries: Entry[];
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** Noon UTC on a yyyy-mm-dd day, so no zone moves it to the day before or after. */
const at = (date: string): Date => new Date(`${date}T12:00:00Z`);
const fmt = (date: string, o: Intl.DateTimeFormatOptions): string =>
  at(date).toLocaleDateString("en-US", { ...o, timeZone: "UTC" });

export const dayNumber = (date: string): number =>
  Math.round((at(date).getTime() - at(BEGAN).getTime()) / DAY_MS) + 1;
export const longDate = (date: string): string =>
  fmt(date, { month: "long", day: "numeric", year: "numeric" });

/** A day's head: its weekday, its date and its number. */
export const dayHead = (date: string): Omit<Day, "entries"> => ({
  date,
  weekday: fmt(date, { weekday: "long" }),
  label: fmt(date, { month: "long", day: "numeric" }),
  n: dayNumber(date),
});

/** Newest day first, and within a day by its order (1 the newest). */
export function byDay(entries: Entry[]): Day[] {
  const sorted = [...entries].sort((a, b) =>
    a.data.date === b.data.date
      ? a.data.order - b.data.order
      : b.data.date.localeCompare(a.data.date),
  );
  const days: Day[] = [];
  for (const e of sorted) {
    const last = days.at(-1);
    if (last !== undefined && last.date === e.data.date) last.entries.push(e);
    else days.push({ ...dayHead(e.data.date), entries: [e] });
  }
  return days;
}

/** "23 changes in the 5 days since work began on December 9, 2026" */
export function totals(entries: Entry[]): string {
  const newest = entries.reduce(
    (m, e) => (e.data.date > m ? e.data.date : m),
    BEGAN,
  );
  const days = dayNumber(newest);
  return `${entries.length} ${entries.length === 1 ? "change" : "changes"} in the ${days} ${days === 1 ? "day" : "days"} since work began on ${longDate(BEGAN)}`;
}
