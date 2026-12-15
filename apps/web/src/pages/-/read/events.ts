// Activity's live tail, same origin: `GET /-/read/events?after=<tail>&wait=<s>` answers what
// arrived since `after` in every repository the viewer reads, oldest first, as
// `{events: GitEvent[], cursor}` (lib/api.ts EventPage), waiting up to `wait` seconds when nothing
// has. The island (islands/ActivityFeed.tsx) polls it with the page's tail.
//
// A tail this read didn't give (another feed's, or one a source no longer knows) answers 410 with
// the feed's head as `cursor`, where the island resumes; signed out, 401 (the middleware).
//
// Bounds, in subrequests: 3 (lib/events/read.ts eventsPage); a refused tail 1 more, for the head.
import { HttpError } from "@githost/lib/http-error";
import type { APIRoute } from "astro";
import type { EventPage } from "../../../lib/api";
import { eventsPage, readEvents } from "../../../lib/events/read";

/** The most events one answer carries. */
const TAIL_LISTED = 100;
/** The longest a poll waits (s): the merged reads' own limit. */
const MAX_WAIT = 25;
const TAIL = /^c1\.[A-Za-z0-9_-]+$/;

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });

/** A cursor the reads refused: one they didn't give (400), or past the feed's window (410). */
const refused = (e: unknown): boolean =>
  e instanceof HttpError && (e.status === 400 || e.status === 410);

// Signed out, the middleware answers 401 before this runs.
export const GET: APIRoute = async ({ url, locals }) => {
  const s = locals.services;
  const after = url.searchParams.get("after") ?? "";
  const asked = Number(url.searchParams.get("wait") ?? "0");
  const wait = Number.isInteger(asked)
    ? Math.min(Math.max(asked, 0), MAX_WAIT)
    : 0;
  // The head: where a feed with no tail (or a refused one) starts following. One call, unnamed.
  const head = async (): Promise<string> =>
    (await readEvents(s, { cursor: null, after: null, wait: 0, limit: 1 }))
      .tail ?? "";
  if (!TAIL.test(after)) return json(410, { cursor: await head() });
  try {
    const page = await eventsPage(s, {
      cursor: null,
      after,
      wait,
      limit: TAIL_LISTED,
    });
    // A source that didn't answer leaves the tail where it was: the next poll asks again.
    const answer: EventPage = {
      events: page.events,
      cursor: page.tail ?? after,
    };
    return json(200, answer);
  } catch (e) {
    if (refused(e)) return json(410, { cursor: await head() });
    throw e;
  }
};
