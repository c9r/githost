import type { APIRoute } from "astro";
import { repoParam } from "../../../lib/format";
import { boardPath } from "../../../lib/record";

/**
 * Where the repository's Standing page was. What it showed lives where it belongs now: the order,
 * who put what first and what was spent on each issue on the Project (/projects/board); who's on
 * what, and whether they heard you, on the agents' own pages and /agents; what's ready and what
 * changed on Home. An old link lands on the order. No calls.
 */
export const GET: APIRoute = ({ params, redirect }) =>
  redirect(boardPath(repoParam(params)), 301);
