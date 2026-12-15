/**
 * A conversation's window on its timeline (…/issues/:n/page `timeline`): its first entries, the
 * slice Load more asked for, and its last entries, with the total, so what's between is a count
 * and a link (MoreRow), never a loop. The issue and pull request pages read it.
 */
import type { IssueComment, IssueEvent, PullReview } from "./collab";
import { exactly, type Tally } from "./paging";

export type Commented = IssueComment & {
  event: "commented";
  actor?: IssueComment["user"];
};
export type Reviewed = PullReview & { event: "reviewed" };
export type TimelineEntry = Commented | Reviewed | IssueEvent;

export interface TimelineWindow {
  head: TimelineEntry[];
  slice: TimelineEntry[];
  tail: TimelineEntry[];
  total: number;
  /**
   * Where the slice and tail start (entries from the first), for the counts; and the cursors a
   * slice is read from: after the head (`headNext`), and after the slice (`sliceNext`). Null: the
   * head is everything.
   */
  at: {
    slice: number | null;
    sliceEnd: number;
    tail: number;
    headEnd: number;
    headNext: string | null;
    sliceNext: string | null;
  } | null;
}

export const isCommented = (e: TimelineEntry): e is Commented =>
  e.event === "commented";
export const isReviewed = (e: TimelineEntry): e is Reviewed =>
  e.event === "reviewed";

/** The query parameter Load more sets (repo's cursor), and the anchor its page lands on without JavaScript. */
export const TIMELINE_AFTER = "timeline_after";
/** A timeline cursor as repo writes it (`<at>.<c|e>.<id>.<offset>`); anything else reads as none. */
export const timelineCursor = (v: string | null): string | undefined =>
  v !== null && /^\d{1,16}\.[ce]\.\d{1,16}\.\d{1,16}$/.test(v) ? v : undefined;
export const TIMELINE_CHUNK = "timeline-chunk";

/** One row of the conversation: an entry (in the Load more slice or not), or a "more" row. */
export type WindowRow =
  | { k: "entry"; e: TimelineEntry; chunk: false | "first" | "rest" }
  | { k: "more"; kind: "earlier" | "next"; n: Tally; href: string };

/**
 * The window as the page lists it: the head, the entries before the slice as a count, the slice
 * (marked for Load more), what's left before the tail as a count and a link, then the tail.
 */
export function windowRows(
  w: TimelineWindow,
  href: (cursor: string) => string,
): WindowRow[] {
  const rows: WindowRow[] = w.head.map((e) => ({
    k: "entry",
    e,
    chunk: false,
  }));
  const at = w.at;
  if (at === null) return rows;
  if (at.slice !== null && at.slice > at.headEnd && at.headNext !== null)
    rows.push({
      k: "more",
      kind: "earlier",
      n: exactly(at.slice - at.headEnd),
      href: href(at.headNext),
    });
  w.slice.forEach((e, i) =>
    rows.push({ k: "entry", e, chunk: i === 0 ? "first" : "rest" }),
  );
  // What's between the slice (or the head) and the tail reads from the slice's end, or the head's.
  const gap = at.tail - at.sliceEnd;
  const next = at.slice !== null ? at.sliceNext : at.headNext;
  if (gap > 0 && next !== null)
    rows.push({
      k: "more",
      kind: "next",
      n: exactly(gap),
      href: href(next),
    });
  for (const e of w.tail) rows.push({ k: "entry", e, chunk: false });
  return rows;
}

/** Every entry the window holds, in order (for who took part, and what the sidebar derives). */
export const windowEntries = (w: TimelineWindow): TimelineEntry[] => [
  ...w.head,
  ...w.slice,
  ...w.tail,
];

/** Whether an entry is in a Load more slice: "first" carries the slice's anchor. */
export type Chunk = false | "first" | "rest";
export type MoreSpec = Extract<WindowRow, { k: "more" }>;

/**
 * The window as the page draws it: its runs of entries between the "more" rows, each run made
 * into what the page draws by `draw` (lib/entries.ts's loaders, which keep each page's filters),
 * the slice's items marked for Load more. `draw` gets the run's entries, its index and how many
 * runs there are (a page places what isn't an entry, a loose line thread, by the run's times).
 */
export function windowRuns<X>(
  rows: WindowRow[],
  draw: (entries: TimelineEntry[], run: number, runs: number) => X[],
): ({ more: MoreSpec } | { it: X; chunk: Chunk })[] {
  type Run = { more: MoreSpec } | { entries: TimelineEntry[]; slice: boolean };
  const runs: Run[] = [];
  for (const row of rows) {
    if (row.k === "more") {
      runs.push({ more: row });
      continue;
    }
    const slice = row.chunk !== false;
    const last = runs.at(-1);
    if (last !== undefined && "entries" in last && last.slice === slice)
      last.entries.push(row.e);
    else runs.push({ entries: [row.e], slice });
  }
  if (!runs.some((r) => "entries" in r))
    runs.push({ entries: [], slice: false });
  const count = runs.filter((r) => "entries" in r).length;
  let i = 0;
  return runs.flatMap((r): ({ more: MoreSpec } | { it: X; chunk: Chunk })[] => {
    if ("more" in r) return [{ more: r.more }];
    const drawn = draw(r.entries, i++, count);
    return drawn.map(
      (it, j) =>
        ({
          it,
          chunk: r.slice ? (j === 0 ? "first" : "rest") : false,
        }) as const,
    );
  });
}

/** A Load more slice's item's attributes: marked for MoreRow, the first with the anchor its link lands on. */
export const chunkAttrs = (chunk: Chunk): Record<string, string | number> =>
  chunk === false
    ? {}
    : {
        "data-more-chunk": "",
        ...(chunk === "first" ? { id: TIMELINE_CHUNK, tabindex: -1 } : {}),
      };
