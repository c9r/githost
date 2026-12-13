// The docs search's answers as JSON, for the as-you-type results (components/docs/DocsSearch.astro).
// Rendered on demand from the bundled index: no subrequest (lib/docs/search.ts).
import type { APIRoute } from "astro";
import index from "virtual:docs-search";
import { search } from "../../lib/docs/search";

export const prerender = false;

export const GET: APIRoute = ({ url }) => {
  const q = (url.searchParams.get("q") ?? "").slice(0, 200);
  const { hits, total, partial } = search(index, q, 8);
  return new Response(JSON.stringify({ q, hits, total, partial }), {
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "public, max-age=300",
    },
  });
};
