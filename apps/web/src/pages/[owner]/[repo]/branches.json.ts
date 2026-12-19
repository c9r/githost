import type { APIRoute } from "astro";
import { HttpError } from "@githost/lib/http-error";
import { ApiError } from "../../../lib/api-error";
import { repoParam } from "../../../lib/format";

/** How many names one search answers: the picker shows them all. */
const NAMES = 30;

/**
 * The branch picker's search of every branch, where its list stops at the latest 100
 * (components/BranchPicker.astro): `GET …/branches.json?q=<words>` answers `{names}`, up to 30
 * branch names containing the words, latest pushed first. A repository the viewer can't read
 * answers as the code read does.
 *
 * Calls: the code read (1), with what it needs to know the viewer; the shell's 2 aren't made.
 */
export const GET: APIRoute = async ({ params, url, locals }) => {
  const json = (status: number, body: unknown): Response =>
    new Response(JSON.stringify(body), {
      status,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "private, no-store",
      },
    });
  const q = (url.searchParams.get("q") ?? "").trim().slice(0, 100);
  if (q === "") return json(200, { names: [] });
  try {
    const code = await locals.services.code();
    const names = await code.branchNames(repoParam(params), q, NAMES);
    return json(200, { names });
  } catch (e) {
    if ((e instanceof HttpError || e instanceof ApiError) && e.status < 500)
      return json(e.status, { message: e.message });
    throw e;
  }
};
