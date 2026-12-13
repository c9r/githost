// GitHub's check run URL, `/<owner>/<repo>/runs/<id>` (the API's html_url for a check run that
// isn't a job's): the commit it reports on, whose page lists its checks. One subrequest.
import type { APIRoute } from "astro";
import { ApiError } from "../../../../lib/api";
import { ciApiPath, commitPath, repoParam } from "../../../../lib/format";

export const GET: APIRoute = async ({ params, locals }) => {
  const repo = repoParam(params);
  try {
    // An empty answer parses as null.
    const run = await locals.api.v3<{ head_sha?: string | undefined } | null>(
      `${ciApiPath(repo).slice("/api/v3".length)}/check-runs/${encodeURIComponent(params.id!)}`,
    );
    if (run?.head_sha !== undefined && run.head_sha !== "")
      return new Response(null, {
        status: 302,
        headers: { location: commitPath(repo, run.head_sha) },
      });
  } catch (e) {
    if (!(e instanceof ApiError) || e.status >= 500) throw e;
  }
  return new Response("Not found", {
    status: 404,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
};
