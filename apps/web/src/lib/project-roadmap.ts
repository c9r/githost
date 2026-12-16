/**
 * A Project's roadmap view, as a model (projects/design/roadmap-ux/ROADMAP-VS-GITHUB.md on the program
 * repository): GitHub's roadmap layout over a view's read. Each item is a bar from its start field to its
 * target field (each a date or an iteration), in the view's groups and order. Markers are the view's:
 * iterations, milestones and item dates. Everything here is pure: RoadmapLayout draws it.
 *
 * The window, scale and ruler are lib/roadmap.ts's, shared with the folder board's roadmap until that
 * goes.
 *
 * @example
 *   const m = roadmapOf(read, view.roadmap, { zoom: "month", at: today, today });
 *   m.groups[0].rows[0].bar // { s, e, left, width, clipStart, clipEnd, ... }
 */
import { dayOf, isDate, isoOf, windowOf, type Window, type Zoom } from "./roadmap.ts";

// ---- the read (idb-projects' 4c). These name its shape until its types land, then become imports.
// It's JSON from the Project, so absence is its null; the model below speaks undefined. ----

/** One iteration of an iteration field: GitHub's ProjectV2IterationFieldIteration. */
export type Iteration = {
  id: string;
  title: string;
  /** YYYY-MM-DD. */
  startDate: string;
  /** Days. */
  duration: number;
};

/** A date field's or an iteration field's value on an item. */
export type DateValue =
  | { date: string }
  | { iteration: Iteration }
  | null;

export type RoadmapItem = {
  id: number;
  title: string;
  /** The issue's or pull request's number; null for a draft. */
  number: number | null;
  /** "owner/name"; null for a draft. */
  repo: string | null;
  kind: "issue" | "pull_request" | "draft";
  state: "open" | "closed" | "merged";
  start: DateValue;
  target: DateValue;
  /** Values of the date fields the view's markers name, by field id. */
  dates: Record<number, string | null>;
  milestone: { title: string; dueOn: string | null } | null;
  updatedAt: string;
};

export type RoadmapGroup = {
  /** The group's value as the read keys it; null for the items without one ("No Status"). */
  key: string | null;
  name: string;
  count: number;
  /** Over the whole group, not its page. */
  span: { start: string | null; target: string | null } | null;
  sums: Record<number, number>;
  items: RoadmapItem[];
  /** The rest of the group's items, a page at a time. */
  cursor: string | null;
};

export type RoadmapRead = {
  groups: RoadmapGroup[];
  /** The view has a sort: rows can't be reordered by hand (GitHub's rule). */
  sorted: boolean;
  truncated: boolean;
  /** Each iteration field the view's dates or markers name, with its iterations. */
  iterations: { fieldId: number; name: string; iterations: Iteration[] }[];
  /** The milestones of items in the window, with their due dates. */
  milestones: { title: string; dueOn: string; repo: string }[];
};

export type RoadmapMarkerSetting =
  | { kind: "iteration"; fieldId: number }
  | { kind: "milestone" }
  | { kind: "date"; fieldId: number };

export type RoadmapSettings = {
  startField: number | null;
  targetField: number | null;
  zoom: Zoom;
  markers: RoadmapMarkerSetting[];
};

// ---- the model ----

/** Where a bar sits: its days (inclusive) and pixels in the window, and which ends it has. */
export type Bar = {
  /** First and last day (days since the epoch), inclusive. */
  s: number;
  e: number;
  /** Which dates are set: a bar with one is a single day at it. */
  has: "both" | "start" | "target";
  /** Pixels from the window's start, and wide; clipped to the window. */
  left: number;
  width: number;
  /** The bar runs on before or after the window. */
  clipStart: boolean;
  clipEnd: boolean;
  /** Entirely outside the window. */
  outside: "before" | "after" | undefined;
};

export type Row = {
  item: RoadmapItem;
  bar: Bar | undefined;
  /** "Fix the cache: Dec 3 to Dec 21, 2026, 19 days" — what a sighted reader takes from position. */
  label: string;
};

export type GroupModel = {
  key: string | null;
  name: string;
  count: number;
  sums: Record<number, number>;
  /** The group's span, drawn on its head. */
  span: Bar | undefined;
  rows: Row[];
  cursor: string | null;
};

export type Marker = {
  kind: "iteration" | "milestone" | "date" | "today";
  label: string;
  /** Day, and pixels from the window's start. */
  d: number;
  x: number;
  /** An iteration's band: its last day and width. */
  e?: number;
  width?: number;
  /** Markers that fall within a label's width of each other share one flag ("3 markers"). */
  stack: number;
};

export type RoadmapModel = {
  window: Window;
  today: number;
  groups: GroupModel[];
  markers: Marker[];
  sorted: boolean;
  truncated: boolean;
  /** The view has no date fields yet: the layout asks for them. */
  unset: boolean;
};

const DAY_MS = 86_400_000;

/** An item's first and last day, and which of its dates are set. */
export type Days = { s: number; e: number; has: Bar["has"] };

/** A value's first or last day: a date is itself, an iteration its first or last day. */
export function dayOfValue(v: DateValue, end: "first" | "last"): number | undefined {
  if (v === null) return undefined;
  if ("date" in v) return isDate(v.date) ? dayOf(v.date) : undefined;
  const s = dayOf(v.iteration.startDate);
  return end === "first" ? s : s + Math.max(1, v.iteration.duration) - 1;
}

/** An item's days, or undefined without either date. A target before the start reads the other way round. */
export function daysOf(
  start: DateValue,
  target: DateValue,
): Days | undefined {
  const s = dayOfValue(start, "first");
  const e = dayOfValue(target, "last");
  if (s !== undefined && e !== undefined)
    return { s: Math.min(s, e), e: Math.max(s, e), has: "both" };
  if (s !== undefined) {
    // An iteration start alone still spans its iteration.
    const last = dayOfValue(start, "last") ?? s;
    return { s, e: last, has: "start" };
  }
  if (e !== undefined) {
    const first = dayOfValue(target, "first") ?? e;
    return { s: first, e, has: "target" };
  }
  return undefined;
}

/** Days placed in the window: pixels, clipped at its edges. */
export function place(
  d: Days,
  w: Window,
): Bar {
  const a = Math.max(d.s, w.start);
  const b = Math.min(d.e, w.end - 1);
  const outside = d.e < w.start ? "before" : d.s >= w.end ? "after" : undefined;
  return {
    ...d,
    left: outside === undefined ? (a - w.start) * w.px : 0,
    width: outside === undefined ? (b - a + 1) * w.px : 0,
    clipStart: d.s < w.start,
    clipEnd: d.e >= w.end,
    outside,
  };
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const said = (d: number): string => {
  const t = new Date(d * DAY_MS);
  return `${MONTHS[t.getUTCMonth()]} ${t.getUTCDate()}, ${t.getUTCFullYear()}`;
};

/** A row's accessible name: its title, then its dates and length in words. */
export function labelOf(item: RoadmapItem, d: Days | undefined): string {
  if (d === undefined) return `${item.title}: no dates`;
  if (d.has === "start") return `${item.title}: starts ${said(d.s)}, no target date`;
  if (d.has === "target") return `${item.title}: target ${said(d.e)}, no start date`;
  const n = d.e - d.s + 1;
  return `${item.title}: ${said(d.s)} to ${said(d.e)}, ${n} ${n === 1 ? "day" : "days"}`;
}

/** A label's width in days at this scale: markers closer than this share a flag. */
const LABEL_PX = 96;

/** The view's markers inside the window, and today, in day order, stacked where they crowd. */
export function markersOf(
  read: RoadmapRead,
  settings: RoadmapSettings,
  w: Window,
  today: number,
): Marker[] {
  const out: Marker[] = [];
  const inside = (d: number) => d >= w.start && d < w.end;
  for (const m of settings.markers) {
    if (m.kind === "milestone") {
      for (const ms of read.milestones) {
        const d = dayOf(ms.dueOn);
        if (inside(d)) out.push({ kind: "milestone", label: ms.title, d, x: (d - w.start) * w.px, stack: 1 });
      }
    } else if (m.kind === "iteration") {
      const f = read.iterations.find((x) => x.fieldId === m.fieldId);
      for (const it of f?.iterations ?? []) {
        const s = dayOf(it.startDate);
        const e = s + Math.max(1, it.duration) - 1;
        if (e < w.start || s >= w.end) continue;
        const a = Math.max(s, w.start);
        const b = Math.min(e, w.end - 1);
        out.push({ kind: "iteration", label: it.title, d: s, x: (a - w.start) * w.px, e, width: (b - a + 1) * w.px, stack: 1 });
      }
    } else {
      // Item dates: one line per distinct date of that field among the items read.
      const seen = new Set<number>();
      for (const g of read.groups)
        for (const it of g.items) {
          const v = it.dates[m.fieldId];
          if (v === null || v === undefined || !isDate(v)) continue;
          const d = dayOf(v);
          if (!inside(d) || seen.has(d)) continue;
          seen.add(d);
          out.push({ kind: "date", label: it.title, d, x: (d - w.start) * w.px, stack: 1 });
        }
    }
  }
  if (inside(today)) out.push({ kind: "today", label: "Today", d: today, x: (today - w.start) * w.px, stack: 1 });
  out.sort((a, b) => a.d - b.d || (a.kind === "today" ? -1 : b.kind === "today" ? 1 : 0));
  // Point markers within a label's width of the one before share its flag. Iterations are bands, and today
  // always has its own.
  const gap = LABEL_PX;
  let head: Marker | undefined;
  for (const m of out) {
    if (m.kind === "iteration" || m.kind === "today") continue;
    if (head !== undefined && m.x - head.x < gap) {
      head.stack += 1;
      m.stack = 0;
    } else head = m;
  }
  return out;
}

/** The roadmap of a view's read, at a zoom, around a day. */
export function roadmapOf(
  read: RoadmapRead,
  settings: RoadmapSettings,
  opts: { zoom: Zoom; at: string | undefined; today: string },
): RoadmapModel {
  const today = dayOf(opts.today);
  const at = isDate(opts.at) ? dayOf(opts.at) : today;
  const w = windowOf(opts.zoom, at);
  const groups = read.groups.map((g): GroupModel => {
    const span =
      g.span === null
        ? undefined
        : daysOf(
            g.span.start === null ? null : { date: g.span.start },
            g.span.target === null ? null : { date: g.span.target },
          );
    return {
      key: g.key,
      name: g.name,
      count: g.count,
      sums: g.sums,
      span: span === undefined ? undefined : place(span, w),
      rows: g.items.map((item): Row => {
        const d = daysOf(item.start, item.target);
        return { item, bar: d === undefined ? undefined : place(d, w), label: labelOf(item, d) };
      }),
      cursor: g.cursor,
    };
  });
  return {
    window: w,
    today,
    groups,
    markers: markersOf(read, settings, w, today),
    sorted: read.sorted,
    truncated: read.truncated,
    unset: settings.startField === null && settings.targetField === null,
  };
}

/** A bar moved by `days` (both ends), or one end moved: the values to write, as the item's fields take them. */
export function moved(
  d: { s: number; e: number },
  how: "move" | "start" | "end",
  days: number,
): { start: string; target: string } {
  const s = how === "end" ? d.s : d.s + days;
  const e = how === "start" ? d.e : d.e + days;
  return { start: isoOf(Math.min(s, e)), target: isoOf(Math.max(s, e)) };
}

/** Where an empty track was clicked, as the dates a new bar takes: that day and the week after it. */
export function scheduledAt(x: number, w: Window): { start: string; target: string } {
  const d = w.start + Math.max(0, Math.floor(x / w.px));
  return { start: isoOf(d), target: isoOf(d + 6) };
}
