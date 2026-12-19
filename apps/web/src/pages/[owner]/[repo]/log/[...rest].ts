// Where a repository's Activity used to be: /<owner>/<repo>/log and the removals under it. Pushes'
// messages and comments link there, so each goes on to the same page at GitHub's address, its query
// kept. It reads nothing: whether the repository is there is the next page's to say.
import type { APIRoute } from "astro";

export const GET: APIRoute = ({ params, url, redirect }) =>
  redirect(
    `/${params.owner ?? ""}/${params.repo ?? ""}/activity${params.rest === undefined ? "" : `/${params.rest}`}${url.search}`,
    301,
  );
