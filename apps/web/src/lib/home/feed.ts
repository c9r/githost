// Home's feed depth: the merged reads page at HOME_EVENTS, so Home follows the cursor back
// toward the viewer's marker, as deep as main's Home read, within the pages its budget leaves.

import type * as ReadsClient from "@githost/repo/reads";

/** A page of the feed: the merged reads' largest. */
export const HOME_EVENTS = 100;
/** How deep the feed reads, as main's Home did: 500 events since the marker, 200 without one. */
export const FEED_SINCE_MARKER = 500;
export const FEED_UNMARKED = 200;

/**
 * The feed back to the marker: the first page, then its cursor's older pages (`older`) while the
 * oldest read is still after `seen`, to FEED_SINCE_MARKER events (FEED_UNMARKED with no marker),
 * and at most `room` more pages. One answer, newest first, whose cursor says whether the feed
 * holds more. Calls: one per page past the first, at most 4.
 */
export async function feedSince(
  first: ReadsClient.EventsAnswer,
  seen: number | undefined,
  room: number,
  older: (cursor: string) => Promise<ReadsClient.EventsAnswer>,
): Promise<ReadsClient.EventsAnswer> {
  const depth = seen === undefined ? FEED_UNMARKED : FEED_SINCE_MARKER;
  const pages = Math.min(depth / HOME_EVENTS - 1, room);
  const events = [...first.events];
  let cursor = first.cursor;
  let omitted = first.omitted ?? 0;
  for (let read = 0; read < pages && cursor !== null; read++) {
    const oldest = events.at(-1);
    if (seen !== undefined && oldest !== undefined && oldest.at <= seen) break;
    const next = await older(cursor);
    events.push(...next.events);
    cursor = next.cursor;
    omitted = Math.max(omitted, next.omitted ?? 0);
  }
  return { ...first, events, cursor, omitted };
}
