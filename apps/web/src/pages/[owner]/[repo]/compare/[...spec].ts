import type { APIRoute } from "astro";
import { comparePath, repoParam } from "../../../../lib/format";
import { compareSpec } from "../../../../lib/compare-spec";

/**
 * GitHub's compare URL, `/<owner>/<repo>/compare/<base>...<head>` (or `<head>` alone, against the
 * default branch): the html_url the API answers for a comparison, and what people paste. The page
 * reads its refs from the query (compare.astro), so this sends the reader there; slashes in branch
 * names stay part of the name. No calls. A diff or patch download (`.diff`, `.patch`) isn't served:
 * 404, rather than a page where a tool expects a diff.
 */
export const GET: APIRoute = ({ params, redirect }) => {
  const spec = compareSpec(params["spec"] ?? "");
  if (spec === null) return new Response("Not Found\n", { status: 404 });
  return redirect(comparePath(repoParam(params), spec.base, spec.head), 301);
};
