// A session's transcript tail, same origin:
// `GET /-/read/transcript?agent=<owner/name>&session=<id>&from=<n>` answers the transcript's next
// chunk from byte `from` as `{from, text, next, final, end}` (lib/account/sessions.ts
// TranscriptChunk): `next` the `from` for the chunk after it (null: the end so far), `final` once
// the session closed it, `end` the byte this chunk reaches. The island (islands/Transcript.tsx)
// polls it from `end` while the session lives, and stops on `final`.
//
// Each chunk is the Account's own page (bounded there). An agent or session the viewer can't read
// answers 404 as auth does; signed out, 401 (the middleware).
//
// Bounds, in subrequests: 2 (the directory's agent by login, auth's transcript page).
import { HttpError } from "@githost/lib/http-error";
import type { APIRoute } from "astro";
import { transcriptChunk } from "../../../lib/account/sessions";

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });

export const GET: APIRoute = async ({ url, locals }) => {
  const agent = url.searchParams.get("agent") ?? "";
  const session = url.searchParams.get("session") ?? "";
  const from = Number(url.searchParams.get("from") ?? "0");
  if (agent === "" || session === "" || !Number.isSafeInteger(from) || from < 0)
    return json(400, { message: "agent, session and from are required" });
  try {
    return json(
      200,
      await transcriptChunk(locals.services, agent, session, from),
    );
  } catch (e) {
    if (e instanceof HttpError && e.status < 500)
      return json(e.status, { message: e.message });
    throw e;
  }
};
