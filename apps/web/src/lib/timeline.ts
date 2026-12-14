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
  /** Where the slice and tail start (entries from the first); null: the head is everything. */
  at: {
    slice: number | null;
    sliceEnd: number;
    tail: number;
    headEnd: number;
  } | null;
}

export const isCommented = (e: TimelineEntry): e is Commented =>
  e.event === "commented";
export const isReviewed = (e: TimelineEntry): e is Reviewed =>
  e.event === "reviewed";

/** The query parameter Load more sets, and the anchor its page lands on without JavaScript. */
export const TIMELINE_FROM = "timeline_from";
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
  href: (from: number) => string,
): WindowRow[] {
  const rows: WindowRow[] = w.head.map((e) => ({
    k: "entry",
    e,
    chunk: false,
  }));
  const at = w.at;
  if (at === null) return rows;
  if (at.slice !== null && at.slice > at.headEnd)
    rows.push({
      k: "more",
      kind: "earlier",
      n: exactly(at.slice - at.headEnd),
      href: href(at.headEnd),
    });
  w.slice.forEach((e, i) =>
    rows.push({ k: "entry", e, chunk: i === 0 ? "first" : "rest" }),
  );
  const gap = at.tail - at.sliceEnd;
  if (gap > 0)
    rows.push({
      k: "more",
      kind: "next",
      n: exactly(gap),
      href: href(at.sliceEnd),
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
