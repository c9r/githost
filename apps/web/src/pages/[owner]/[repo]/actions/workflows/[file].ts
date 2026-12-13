// GitHub's workflow URL, `/<owner>/<repo>/actions/workflows/<file>` (the API's html_url for a
// workflow): the Actions tab filtered to that workflow.
import type { APIRoute } from "astro";
import { repoActionsPath, repoParam } from "../../../../../lib/format";

export const GET: APIRoute = ({ params }) =>
  new Response(null, {
    status: 301,
    headers: {
      location: `${repoActionsPath(repoParam(params))}?${new URLSearchParams({ workflow: params.file! })}`,
    },
  });
