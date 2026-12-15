// The repository's code reads as REST v3 gives them (a commit; a commit's provenance), as
// @githost/rest/commits shapes them, on the caller's `code` claim. The Repo object decides who may
// read and resolves the ref.
//
// Subrequests: the caller (CALLER_CALLS), then rest's own (BOUNDS.getCommit 4, getProvenance 2,
// searchCode 5: one a named repository).
import * as Commits from "@githost/rest/commits";
import * as Search from "@githost/rest/search";
import { HttpError } from "@githost/lib/http-error";
import { READ_METER, depsOf, type RestCall } from "./rest-ops.ts";
import { json } from "./rest-http.ts";

/** A positive integer query parameter, or null when absent; 422 otherwise. */
function countOf(url: URL, key: string): number | null {
  const raw = url.searchParams.get(key);
  if (raw === null) return null;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1)
    throw new HttpError({
      status: 422,
      type: "validation",
      message: key + " must be a positive integer",
    });
  return n;
}

/** @route GET /api/v3/repos/:owner/:repo/commits/:ref */
async function getCommit(
  call: RestCall,
  owner: string,
  name: string,
  ref: string,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  return json(
    await Commits.getCommit(deps, owner, name, ref, {
      page: countOf(call.url, "page"),
      perPage: countOf(call.url, "per_page"),
    }),
  );
}

/** @route GET /api/v3/repos/:owner/:repo/provenance/:ref */
async function getProvenance(
  call: RestCall,
  owner: string,
  name: string,
  ref: string,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  return json(await Commits.getProvenance(deps, owner, name, ref));
}

/** GitHub's media type asking for each item's `text_matches`. */
const TEXT_MATCH = "application/vnd.github.text-match+json";

/** @route GET /api/v3/search/code */
async function searchCode(call: RestCall): Promise<Response> {
  const p = call.url.searchParams;
  const q = p.get("q") ?? "";
  // Each repository searched is charged, as main's did.
  const deps = await depsOf(call, { ...READ_METER, cost: Search.chargeOf(q) });
  return json(
    await Search.searchCode(deps, {
      q,
      page: p.get("page"),
      perPage: p.get("per_page"),
      textMatch: (call.request.headers.get("accept") ?? "")
        .split(",")
        .some((t) => t.trim().split(";")[0] === TEXT_MATCH),
    }),
  );
}

export { getCommit, getProvenance, searchCode };
