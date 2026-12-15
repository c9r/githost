// A profile's live tail, same origin: `GET /-/read/activity/<login>?after=<tail>&wait=<s>` answers
// what `login` (a person, or an agent as `owner/name`) did since `after` in the repositories the
// viewer reads, oldest first, as `{events: GitEvent[], cursor}` (lib/api.ts EventPage), waiting up
// to `wait` seconds when nothing has: /-/read/events's tail, of one account's acts (the merged
// reads' actorId). The profile's ActivityFeed island polls it from the tail its page rendered.
//
// A login that's no account answers 404 (the island stops); no tail, or one the reads refuse
// (another feed's, or past its window), 410 with the feed's head as `cursor`, where the island
// resumes; a tail that isn't one at all, 400; signed out, 401 (the middleware).
//
// Bounds, in subrequests: the login 1, then the tail 3 (lib/events/read.ts eventsPage); a refused
// tail 1, for the head, instead.
import { accountByLogin, agentsByLogins } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import type { APIRoute } from "astro";
import type { EventPage } from "../../../../lib/api";
import { eventsPage, readEvents } from "../../../../lib/events/read";
import { loginParam } from "../../../../lib/format";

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
export const GET: APIRoute = async ({ params, url, locals }) => {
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
  const login = loginParam(params.name);
  s.budget.spend("directory account by login");
  const directory = await s.directory();
  const id = login.includes("/")
    ? (await agentsByLogins(directory, [login])).get(login.toLowerCase())?.id
    : (await accountByLogin(directory, login))?.id;
  if (id === undefined) return json(404, { message: "Not Found" });
  if (after === "") return json(410, { cursor: await head() });
  if (!TAIL.test(after))
    return json(400, { message: "after is a tail this feed gave" });
  try {
    const page = await eventsPage(s, {
      cursor: null,
      after,
      wait,
      limit: TAIL_LISTED,
      actorId: id,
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
