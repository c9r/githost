// Add item's `#` picker, same origin: `GET /-/read/pick?text=<what's typed>` answers
// {picks, none} (lib/projects/pick.ts): the viewer's repositories for `#name`, a repository's
// issues and pull requests for `owner/repo#words` or `#12`. Text that asks for neither answers no
// picks. Signed out, 401 (the middleware).
//
// Bounds, in subrequests: at most 2 (lib/projects/pick.ts).
import { HttpError } from "@githost/lib/http-error";
import type { APIRoute } from "astro";
import { pickAskOf, picks } from "../../../lib/projects/pick";

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });

export const GET: APIRoute = async ({ url, locals }) => {
  const ask = pickAskOf(url.searchParams.get("text") ?? "");
  if (ask === undefined) return json(200, { picks: [], none: null });
  try {
    return json(200, await picks(locals.services, ask));
  } catch (e) {
    if (e instanceof HttpError && e.status < 500)
      return json(e.status, { message: e.message });
    throw e;
  }
};
