// The old repository URLs, `/r/<name>/…`: acceptance's repositories now live at
// `/acceptance/<name>/…` (GitHub's `/<owner>/<repo>`). Path and query are kept. GET and HEAD get a
// 301; anything else a 308, so an old form's POST still lands, with its body, at the new page.
import type { APIRoute } from "astro";
import { ACCEPTANCE } from "../../lib/format";

export const ALL: APIRoute = ({ params, url, request }) => {
  const to = `/${ACCEPTANCE}/${params.path ?? ""}${url.search}`;
  const status =
    request.method === "GET" || request.method === "HEAD" ? 301 : 308;
  return new Response(null, { status, headers: { location: to } });
};
