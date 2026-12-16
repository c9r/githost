// When a workflow's `on.schedule` runs next, as GitHub reads it: POSIX cron's five fields, in UTC or
// the entry's IANA `timezone`, and never sooner than five minutes after the run before. Pure.
//
// In a zone with daylight saving time, a time the clocks skip runs at the first time after the gap
// (GitHub's 2:30 that becomes 3:00). GitHub doesn't say what a time that comes twice does: here a
// schedule that names its hour runs the first time only, and one that runs every hour runs through
// both, as cron does.

/** One `on.schedule` entry. */
interface Schedule {
  readonly cron: string;
  /** An IANA name; null is UTC. */
  readonly timezone: string | null;
}

/** The fields of a parsed cron line: the values each allows. */
interface Cron {
  readonly minutes: ReadonlySet<number>;
  readonly hours: ReadonlySet<number>;
  readonly days: ReadonlySet<number>;
  readonly months: ReadonlySet<number>;
  readonly weekdays: ReadonlySet<number>;
  /** The hour is `*`-based: it runs through a repeated hour. */
  readonly everyHour: boolean;
  /** POSIX: a day matches either field when both are restricted, else the restricted one. */
  readonly eitherDay: boolean;
}

/** A wall clock's reading, to the minute. */
interface Wall {
  readonly month: number;
  readonly day: number;
  readonly weekday: number;
  readonly hour: number;
  readonly minute: number;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** GitHub's shortest interval between a schedule's runs. */
const MIN_INTERVAL_MS = 5 * MINUTE;
/** Past this no run is coming: February 29 is at most eight years away (1896 to 1904, 2096 to 2104). */
const HORIZON_MS = 8 * 366 * DAY;

const MONTHS = [
  "JAN",
  "FEB",
  "MAR",
  "APR",
  "MAY",
  "JUN",
  "JUL",
  "AUG",
  "SEP",
  "OCT",
  "NOV",
  "DEC",
];
const WEEKDAYS = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];

interface Field {
  readonly name: string;
  readonly min: number;
  readonly max: number;
  readonly names: readonly string[];
}

const FIELDS = {
  minutes: { name: "minute", min: 0, max: 59, names: [] },
  hours: { name: "hour", min: 0, max: 23, names: [] },
  days: { name: "day of the month", min: 1, max: 31, names: [] },
  months: { name: "month", min: 1, max: 12, names: MONTHS },
  weekdays: { name: "day of the week", min: 0, max: 6, names: WEEKDAYS },
} satisfies Record<string, Field>;

/** What's wrong with an entry, in words for whoever wrote it. */
class CronError extends Error {}

/** `text` as one of the field's values: a number in range, or its name (JAN, SUN). */
function valueOf(text: string, f: Field): number {
  const named = f.names.indexOf(text.toUpperCase());
  const n =
    named !== -1 ? named + f.min : /^\d+$/.test(text) ? Number(text) : -1;
  if (n < f.min || n > f.max)
    throw new CronError(
      `the ${f.name} ${JSON.stringify(text)} isn't ${String(f.min)} to ${String(f.max)}`,
    );
  return n;
}

function fieldOf(text: string, f: Field): ReadonlySet<number> {
  const out = new Set<number>();
  for (const item of text.split(",")) {
    const [range = "", step, extra] = item.split("/");
    if (extra !== undefined || (step !== undefined && !/^[1-9]\d*$/.test(step)))
      throw new CronError(
        `the ${f.name} ${JSON.stringify(item)} has no step GitHub reads`,
      );
    const [from = "", to, more] = range.split("-");
    if (more !== undefined)
      throw new CronError(
        `the ${f.name} ${JSON.stringify(item)} isn't a range`,
      );
    const low = range === "*" ? f.min : valueOf(from, f);
    const high =
      range === "*" || (to === undefined && step !== undefined)
        ? f.max
        : to === undefined
          ? low
          : valueOf(to, f);
    if (high < low)
      throw new CronError(
        `the ${f.name} ${JSON.stringify(item)} ends before it starts`,
      );
    for (let n = low; n <= high; n += Number(step ?? 1)) out.add(n);
  }
  return out;
}

/** The parsed line, or a CronError saying what's wrong with it. */
function parseCron(cron: string): Cron {
  const parts = cron.trim().split(/\s+/);
  const [minute, hour, day, month, weekday] = parts;
  if (
    parts.length !== 5 ||
    minute === undefined ||
    hour === undefined ||
    day === undefined ||
    month === undefined ||
    weekday === undefined
  )
    throw new CronError(
      "a schedule is five fields: minute, hour, day of the month, month, day of the week" +
        (cron.trim().startsWith("@")
          ? ` (${cron.trim()} isn't one GitHub reads)`
          : ""),
    );
  return {
    minutes: fieldOf(minute, FIELDS.minutes),
    hours: fieldOf(hour, FIELDS.hours),
    days: fieldOf(day, FIELDS.days),
    months: fieldOf(month, FIELDS.months),
    weekdays: fieldOf(weekday, FIELDS.weekdays),
    everyHour: hour.startsWith("*"),
    eitherDay: !day.startsWith("*") && !weekday.startsWith("*"),
  };
}

type Clock = (at: number) => Wall;

const utc: Clock = (at) => {
  const d = new Date(at);
  return {
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    weekday: d.getUTCDay(),
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
  };
};

/** The wall clock of `timezone`, or a CronError for a name that isn't one. */
function clockOf(timezone: string | null): Clock {
  if (timezone === null) return utc;
  let format: Intl.DateTimeFormat;
  try {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      hourCycle: "h23",
      month: "numeric",
      day: "numeric",
      weekday: "short",
      hour: "numeric",
      minute: "numeric",
    });
  } catch {
    throw new CronError(
      `the timezone ${JSON.stringify(timezone)} isn't an IANA name`,
    );
  }
  return (at) => {
    const parts = new Map(
      format.formatToParts(at).map((p) => [p.type, p.value]),
    );
    const num = (k: Intl.DateTimeFormatPartTypes): number =>
      Number(parts.get(k));
    return {
      month: num("month"),
      day: num("day"),
      weekday: WEEKDAYS.indexOf((parts.get("weekday") ?? "").toUpperCase()),
      hour: num("hour"),
      minute: num("minute"),
    };
  };
}

const dayMatches = (c: Cron, w: Wall): boolean => {
  if (!c.months.has(w.month)) return false;
  const day = c.days.has(w.day);
  const weekday = c.weekdays.has(w.weekday);
  return c.eitherDay ? day || weekday : day && weekday;
};

const ofDay = (w: Wall): number => w.hour * 60 + w.minute;

/**
 * How far the clock moved, in minutes, in the minute before `at`, past the minute that went by:
 * 60 when an hour was skipped, -60 when one is about to repeat, 0 nearly always.
 */
function shiftAt(clock: Clock, at: number): number {
  const moved = ofDay(clock(at)) - ofDay(clock(at - MINUTE)) - 1;
  // Across midnight the day's minutes start over.
  return moved < -720 ? moved + 1440 : moved > 720 ? moved - 1440 : moved;
}

/** Whether the clock read `w` already, within the three hours before `at`: its second time round. */
function isRepeat(clock: Clock, at: number, w: Wall): boolean {
  for (const back of [HOUR / 2, HOUR, 2 * HOUR, 3 * HOUR]) {
    const was = clock(at - back);
    if (was.day === w.day && was.hour === w.hour && was.minute === w.minute)
      return true;
  }
  return false;
}

/**
 * The first time after `after` the schedule runs, or null when it never does (February 30). Walks
 * the clock a day at a time to a day that matches, then an hour, then a minute, so it reads the
 * clock at most a few thousand times however rare the schedule.
 */
function nextRun(schedule: Schedule, after: number): number | null {
  const c = parseCron(schedule.cron);
  const clock = clockOf(schedule.timezone);
  let at = Math.floor(after / MINUTE) * MINUTE + MINUTE;
  const end = after + HORIZON_MS;
  while (at <= end) {
    const w = clock(at);
    if (schedule.timezone !== null) {
      const skipped = shiftAt(clock, at);
      // The clocks jumped to `at`: a time they skipped runs now.
      if (skipped > 0 && dayMatches(c, w))
        for (let m = ofDay(w) - skipped; m < ofDay(w); m++)
          if (
            m >= 0 &&
            c.hours.has(Math.floor(m / 60)) &&
            c.minutes.has(m % 60)
          )
            return at;
    }
    if (!dayMatches(c, w)) {
      at = startOfNextDay(clock, at, w);
      continue;
    }
    if (!c.hours.has(w.hour)) {
      at = startOfNextHour(clock, at, w);
      continue;
    }
    if (
      c.minutes.has(w.minute) &&
      (c.everyHour || schedule.timezone === null || !isRepeat(clock, at, w))
    )
      return at;
    at += MINUTE;
  }
  return null;
}

/** The next hour's first minute, or where the clocks jump before it. */
function startOfNextHour(clock: Clock, at: number, w: Wall): number {
  const next = at + (60 - w.minute) * MINUTE;
  // A zone that moves by half an hour: stop where its clock jumped.
  return clock(next).minute === 0 ? next : firstChange(clock, at, next);
}

function startOfNextDay(clock: Clock, at: number, w: Wall): number {
  const next = at + (1440 - ofDay(w)) * MINUTE;
  const there = clock(next);
  if (ofDay(there) === 0) return next;
  // The clocks moved on the way: back to the day's first minute, or where a skipped midnight ends.
  return there.day === w.day ? next : firstOfDay(clock, next, there.day);
}

function firstOfDay(clock: Clock, at: number, day: number): number {
  let t = at;
  while (clock(t - MINUTE).day === day) t -= MINUTE;
  return t;
}

function firstChange(clock: Clock, from: number, to: number): number {
  for (let t = from + MINUTE; t < to; t += MINUTE)
    if (shiftAt(clock, t) !== 0) return t;
  return to;
}

/**
 * When the schedule runs after the run at `last`: not within GitHub's five minutes, and not before
 * `now`, so runs a sleeping host missed aren't made up for.
 */
function runAfter(
  schedule: Schedule,
  last: number,
  now: number,
): number | null {
  return nextRun(schedule, Math.max(last + MIN_INTERVAL_MS - MINUTE, now));
}

/** Throws a CronError when GitHub wouldn't read `schedule`. */
function checkSchedule(schedule: Schedule): void {
  parseCron(schedule.cron);
  clockOf(schedule.timezone);
}

export type { Schedule };
export { checkSchedule, CronError, nextRun, runAfter };
