// A session's transcript tail, same origin:
// `GET /-/read/transcript?agent=<owner/name>&session=<id>&harness=<harness>&from=<n>&line=<n>&repo=<owner/name>`
// answers the transcript's next chunk from byte `from`, read by its harness's adapter
// (lib/harness/harnesses.ts) into the conversation's rows (lines
// numbered from `line`) with its words rendered in `repo`, the session goal's repository, as
// `{from, rows, answers, line, next, final, end}` (lib/account/transcript-view.ts TranscriptRows):
// `next` the `from` for the chunk after it (null: the end so far), `final` once the session closed
// it, `end` the byte this chunk reaches. The island (islands/Transcript.tsx) polls it from `end`
// while the session lives, and stops on `final`. The render runs as the viewer, so `repo` can
// only name a repository they read; any other leaves the words as text.
//
// Each chunk is the Account's own page (bounded there). An agent or session the viewer can't read
// answers 404 as auth does; signed out, 401 (the middleware).
//
// Bounds, in subrequests: 2 (the directory's agent by login, auth's transcript page), then the
// repository by name 1 and the render's ROWS_CALLS (3): 6.
import { HttpError } from "@githost/lib/http-error";
import type { APIRoute } from "astro";
import { transcriptChunk } from "../../../lib/account/sessions";
import { goalRepo, rowsOf } from "../../../lib/account/transcript-view";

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
  const line = Number(url.searchParams.get("line") ?? "1");
  const repo = url.searchParams.get("repo") ?? "";
  const harness = url.searchParams.get("harness") ?? "";
  if (
    agent === "" ||
    session === "" ||
    !Number.isSafeInteger(from) ||
    from < 0 ||
    !Number.isSafeInteger(line) ||
    line < 1
  )
    return json(400, { message: "agent, session and from are required" });
  try {
    return json(
      200,
      await rowsOf(
        locals.services,
        await transcriptChunk(locals.services, agent, session, from),
        line,
        harness,
        await goalRepo(locals.services, repo === "" ? null : repo),
      ),
    );
  } catch (e) {
    if (e instanceof HttpError && e.status < 500)
      return json(e.status, { message: e.message });
    throw e;
  }
};
