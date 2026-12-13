// GitHub's job URL, `/<owner>/<repo>/actions/runs/<run>/job/<id>` (the API's html_url for a job
// and its check run): the job page lives at `…/actions/jobs/<id>`.
import type { APIRoute } from "astro";
import { jobPath, repoParam } from "../../../../../../../lib/format";

export const GET: APIRoute = ({ params, url }) =>
  new Response(null, {
    status: 301,
    headers: { location: jobPath(repoParam(params), params.job!) + url.search },
  });
