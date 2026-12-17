// Home's feed depth: a first page of HOME_EVENTS beside Home's other first reads, and when the
// viewer's marker is older than that page, the rest back toward it in one more read, as deep as
// main's Home read. #393 J1: it read four more pages of 100 one after another (a merged read each,
// four hops apiece), most of a slow Home for someone with busy agents.

import type * as ReadsClient from "@githost/repo/reads";

/** The feed's first page: read beside the marker, before it's known how deep to go. */
export const HOME_EVENTS = 100;
/** How deep the feed reads, as main's Home did: 500 events since the marker, 200 without one. */
export const FEED_SINCE_MARKER = 500;
export const FEED_UNMARKED = 200;

/**
 * The feed back to the marker: the first page, then, while its oldest event is still after
 * `seen`, the rest to FEED_SINCE_MARKER events (FEED_UNMARKED with no marker) in one read from its
 * cursor (`older`, which a merged page answers to 400). One answer, newest first, whose cursor says
 * whether the feed holds more. Calls: at most one past the first, none when `room` is less than 1.
 */
export async function feedSince(
  first: ReadsClient.EventsAnswer,
  seen: number | undefined,
  room: number,
  older: (cursor: string, limit: number) => Promise<ReadsClient.EventsAnswer>,
): Promise<ReadsClient.EventsAnswer> {
  const depth = seen === undefined ? FEED_UNMARKED : FEED_SINCE_MARKER;
  const oldest = first.events.at(-1);
  const rest = depth - first.events.length;
  if (
    room < 1 ||
    first.cursor === null ||
    rest < 1 ||
    (seen !== undefined && oldest !== undefined && oldest.at <= seen)
  )
    return first;
  const next = await older(first.cursor, rest);
  return {
    ...first,
    events: [...first.events, ...next.events],
    cursor: next.cursor,
    omitted: Math.max(first.omitted ?? 0, next.omitted ?? 0),
  };
}
