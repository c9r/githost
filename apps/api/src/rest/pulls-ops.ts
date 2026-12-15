// REST v3's pull requests (docs/api/v3.md): list, read, edit and merge; reviews; line comments and
// replies; and the merge queue (ours: GitHub's is GraphQL's). Each is one @githost/rest function on
// the caller's seal; the Repo object decides who may. api checks only that a write has a caller,
// and adds GitHub's paging, Link, status codes and Location.
//
// Subrequests: the caller (CALLER_CALLS), then the rest function's own bound (its BOUNDS), each
// route's sum in routes.ts.
import { HttpError } from "@githost/lib/http-error";
import type { Deps } from "@githost/rest/deps";
import * as Pulls from "@githost/rest/pulls";
import { json, pageQueryOf, pageResponse } from "./rest-http.ts";
import {
  READ_METER,
  WRITE_METER,
  bodyOf,
  depsOf,
  type RestCall,
} from "./rest-ops.ts";

const notFound = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "Not Found" });

/** A path's number (a pull's, a comment's): 404 for anything else, as GitHub answers. */
function numberOf(segment: string): number {
  const n = Number(segment);
  if (!/^[1-9]\d{0,15}$/.test(segment) || !Number.isSafeInteger(n))
    throw notFound();
  return n;
}

/** A write's deps and body: 401 for a stranger, before the body is read. */
async function writing(
  call: RestCall,
): Promise<{ readonly deps: Deps; readonly body: Pulls.Body }> {
  const deps = await depsOf(call, WRITE_METER);
  if (deps.viewer === undefined)
    throw new HttpError({
      status: 401,
      type: "unauthenticated",
      message: "Requires authentication",
    });
  return { deps, body: await bodyOf(call.request) };
}

/** A query parameter, or undefined when absent. */
function param(url: URL, key: string): string | undefined {
  return url.searchParams.get(key) ?? undefined;
}

/** @route GET /api/v3/repos/:owner/:repo/pulls */
async function listPulls(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  const page = await Pulls.listPulls(
    deps,
    owner,
    name,
    {
      state: param(call.url, "state"),
      head: param(call.url, "head"),
      base: param(call.url, "base"),
      sort: param(call.url, "sort"),
      direction: param(call.url, "direction"),
    },
    pageQueryOf(call.url),
  );
  return pageResponse(deps.origin, call.url, page);
}

/** @route GET /api/v3/repos/:owner/:repo/pulls/:number */
async function getPull(
  call: RestCall,
  owner: string,
  name: string,
  number: string,
): Promise<Response> {
  const n = numberOf(number);
  return json(
    await Pulls.getPull(await depsOf(call, READ_METER), owner, name, n),
  );
}

/** @route PATCH /api/v3/repos/:owner/:repo/pulls/:number */
async function patchPull(
  call: RestCall,
  owner: string,
  name: string,
  number: string,
): Promise<Response> {
  const n = numberOf(number);
  const { deps, body } = await writing(call);
  return json(await Pulls.editPull(deps, owner, name, n, body));
}

/** @route PUT /api/v3/repos/:owner/:repo/pulls/:number/merge */
async function putMerge(
  call: RestCall,
  owner: string,
  name: string,
  number: string,
): Promise<Response> {
  const n = numberOf(number);
  const { deps, body } = await writing(call);
  return json(await Pulls.mergePull(deps, owner, name, n, body));
}

/** @route POST /api/v3/repos/:owner/:repo/pulls/:number/reviews */
async function postReview(
  call: RestCall,
  owner: string,
  name: string,
  number: string,
): Promise<Response> {
  const n = numberOf(number);
  const { deps, body } = await writing(call);
  // GitHub answers a review 200, submitted or pending.
  return json(await Pulls.createReview(deps, owner, name, n, body));
}

/** @route GET /api/v3/repos/:owner/:repo/pulls/:number/reviews */
async function listReviews(
  call: RestCall,
  owner: string,
  name: string,
  number: string,
): Promise<Response> {
  const n = numberOf(number);
  const deps = await depsOf(call, READ_METER);
  const page = await Pulls.listReviews(
    deps,
    owner,
    name,
    n,
    pageQueryOf(call.url),
  );
  return pageResponse(deps.origin, call.url, page);
}

/** @route GET /api/v3/repos/:owner/:repo/pulls/:number/comments */
async function listComments(
  call: RestCall,
  owner: string,
  name: string,
  number: string,
): Promise<Response> {
  const n = numberOf(number);
  const deps = await depsOf(call, READ_METER);
  const page = await Pulls.listReviewComments(
    deps,
    owner,
    name,
    n,
    pageQueryOf(call.url),
  );
  return pageResponse(deps.origin, call.url, page);
}

/** @route POST /api/v3/repos/:owner/:repo/pulls/:number/comments */
async function postComment(
  call: RestCall,
  owner: string,
  name: string,
  number: string,
): Promise<Response> {
  const n = numberOf(number);
  const { deps, body } = await writing(call);
  const c = await Pulls.createReviewComment(deps, owner, name, n, body);
  return json(c, 201, { Location: c.url });
}

/** @route POST /api/v3/repos/:owner/:repo/pulls/:number/comments/:comment_id/replies */
async function postReply(
  call: RestCall,
  owner: string,
  name: string,
  number: string,
  commentId: string,
): Promise<Response> {
  const n = numberOf(number);
  const id = numberOf(commentId);
  const { deps, body } = await writing(call);
  const c = await Pulls.createReply(deps, owner, name, n, id, body);
  return json(c, 201, { Location: c.url });
}

/** @route PUT /api/v3/repos/:owner/:repo/pulls/:number/queue */
async function putQueue(
  call: RestCall,
  owner: string,
  name: string,
  number: string,
): Promise<Response> {
  const n = numberOf(number);
  const { deps, body } = await writing(call);
  return json(await Pulls.enqueuePull(deps, owner, name, n, body), 201);
}

/** @route GET /api/v3/repos/:owner/:repo/merge-queue */
async function getMergeQueue(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  return json(
    await Pulls.mergeQueue(
      await depsOf(call, READ_METER),
      owner,
      name,
      param(call.url, "branch") ?? "",
    ),
  );
}

export {
  getMergeQueue,
  getPull,
  listComments,
  listPulls,
  listReviews,
  patchPull,
  postComment,
  postReply,
  postReview,
  putMerge,
  putQueue,
};
