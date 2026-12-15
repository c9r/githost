// A live session's page polls this beside its transcript, same origin:
// `GET /-/read/session?agent=<owner/name>&session=<id>` answers `{state, events}` (lib/account/
// sessions.ts SessionTick): the session's state as the page's header says it, and the agent's latest
// acts, which the island places in the transcript. The island asks every few transcript polls and
// stops once the state is `ended`.
//
// An agent or session the viewer can't read answers 404 as auth does; signed out, 401 (the
// middleware).
//
// Bounds, in subrequests: 8 (directory 1, its tree 1, the session 1, its budget 1, the agent's
// activity 4).
import { HttpError } from "@githost/lib/http-error";
import type { APIRoute } from "astro";
import { sessionTick } from "../../../lib/account/sessions";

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
  if (agent === "" || session === "")
    return json(400, { message: "agent and session are required" });
  try {
    return json(200, await sessionTick(locals.services, agent, session));
  } catch (e) {
    if (e instanceof HttpError && e.status < 500)
      return json(e.status, { message: e.message });
    throw e;
  }
};
