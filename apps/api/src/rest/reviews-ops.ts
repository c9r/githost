// REST v3's routes for a pull request's reviews once they exist (docs/api/pulls.md): a pending
// review's comments, submission and discard; a review's edit and dismissal; a line comment's edit,
// deletion and reactions; threads and their resolution; suggestions; and auto-merge. Opening,
// listing and reading are in pulls-ops.ts. Each is one @githost/rest function on the caller's seal;
// the Repo object decides who may.
//
// Subrequests: the caller (CALLER_CALLS), then the rest function's own bound (its BOUNDS), each
// route's sum in routes.ts.
import * as Reviews from "@githost/rest/reviews";
import { numberOf, writing } from "./pulls-ops.ts";
import {
  json,
  pageQueryOf,
  pageResponse,
  tellingLeftOut,
} from "./rest-http.ts";
import { READ_METER, depsOf, type RestCall } from "./rest-ops.ts";

const noContent = (): Response => new Response(null, { status: 204 });

/**
 * @route POST /api/v3/repos/:owner/:repo/pulls/:number/reviews/:review_id/events
 */
async function postEvent(
  call: RestCall,
  owner: string,
  name: string,
  number: string,
  id: string,
): Promise<Response> {
  const [n, reviewId] = [numberOf(number), numberOf(id)];
  const { deps, body } = await writing(call);
  const { review, said } = await Reviews.submitReview(
    deps,
    owner,
    name,
    n,
    reviewId,
    body,
  );
  // Whom its summary and its drafts name, told together now.
  return tellingLeftOut(json(review), owner + "/" + name, said);
}

/**
 * @route PUT /api/v3/repos/:owner/:repo/pulls/:number/reviews/:review_id
 */
async function putReview(
  call: RestCall,
  owner: string,
  name: string,
  number: string,
  id: string,
): Promise<Response> {
  const [n, reviewId] = [numberOf(number), numberOf(id)];
  const { deps, body } = await writing(call);
  return json(await Reviews.editReview(deps, owner, name, n, reviewId, body));
}

/**
 * @route DELETE /api/v3/repos/:owner/:repo/pulls/:number/reviews/:review_id: GitHub answers the review it discards.
 */
async function deleteReview(
  call: RestCall,
  owner: string,
  name: string,
  number: string,
  id: string,
): Promise<Response> {
  const [n, reviewId] = [numberOf(number), numberOf(id)];
  const { deps } = await writing(call);
  return json(await Reviews.discardReview(deps, owner, name, n, reviewId));
}

/**
 * @route PUT /api/v3/repos/:owner/:repo/pulls/:number/reviews/:review_id/dismissals
 */
async function putDismissal(
  call: RestCall,
  owner: string,
  name: string,
  number: string,
  id: string,
): Promise<Response> {
  const [n, reviewId] = [numberOf(number), numberOf(id)];
  const { deps, body } = await writing(call);
  return json(
    await Reviews.dismissReview(deps, owner, name, n, reviewId, body),
  );
}

/**
 * @route POST /api/v3/repos/:owner/:repo/pulls/:number/reviews/:review_id/comments
 */
async function postReviewComment(
  call: RestCall,
  owner: string,
  name: string,
  number: string,
  id: string,
): Promise<Response> {
  const [n, reviewId] = [numberOf(number), numberOf(id)];
  const { deps, body } = await writing(call);
  const c = await Reviews.addReviewComment(
    deps,
    owner,
    name,
    n,
    reviewId,
    body,
  );
  return json(c, 201, { Location: c.url });
}

/**
 * @route PATCH /api/v3/repos/:owner/:repo/pulls/comments/:comment_id
 */
async function patchComment(
  call: RestCall,
  owner: string,
  name: string,
  id: string,
): Promise<Response> {
  const commentId = numberOf(id);
  const { deps, body } = await writing(call);
  return json(
    await Reviews.editReviewComment(deps, owner, name, commentId, body),
  );
}

/**
 * @route DELETE /api/v3/repos/:owner/:repo/pulls/comments/:comment_id
 */
async function deleteComment(
  call: RestCall,
  owner: string,
  name: string,
  id: string,
): Promise<Response> {
  const commentId = numberOf(id);
  const { deps } = await writing(call);
  await Reviews.deleteReviewComment(deps, owner, name, commentId);
  return noContent();
}

/**
 * @route GET /api/v3/repos/:owner/:repo/pulls/comments/:comment_id/reactions
 */
async function listReactions(
  call: RestCall,
  owner: string,
  name: string,
  id: string,
): Promise<Response> {
  const commentId = numberOf(id);
  const deps = await depsOf(call, READ_METER);
  const page = await Reviews.listCommentReactions(
    deps,
    owner,
    name,
    commentId,
    call.url.searchParams.get("content") ?? undefined,
    pageQueryOf(call.url),
  );
  return pageResponse(deps.origin, call.url, page);
}

/**
 * @route POST /api/v3/repos/:owner/:repo/pulls/comments/:comment_id/reactions
 */
async function postReaction(
  call: RestCall,
  owner: string,
  name: string,
  id: string,
): Promise<Response> {
  const commentId = numberOf(id);
  const { deps, body } = await writing(call);
  const r = await Reviews.createCommentReaction(
    deps,
    owner,
    name,
    commentId,
    body,
  );
  return json(r.reaction, r.created ? 201 : 200);
}

/**
 * @route DELETE /api/v3/repos/:owner/:repo/pulls/comments/:comment_id/reactions/:reaction_id
 */
async function deleteReaction(
  call: RestCall,
  owner: string,
  name: string,
  id: string,
  reaction: string,
): Promise<Response> {
  const [commentId, reactionId] = [numberOf(id), numberOf(reaction)];
  const { deps } = await writing(call);
  await Reviews.deleteCommentReaction(deps, owner, name, commentId, reactionId);
  return noContent();
}

/**
 * @route GET /api/v3/repos/:owner/:repo/pulls/:number/threads
 */
async function listThreads(
  call: RestCall,
  owner: string,
  name: string,
  number: string,
): Promise<Response> {
  const n = numberOf(number);
  const deps = await depsOf(call, READ_METER);
  const page = await Reviews.listThreads(
    deps,
    owner,
    name,
    n,
    pageQueryOf(call.url),
  );
  return pageResponse(deps.origin, call.url, page);
}

/**
 * @route PUT /api/v3/repos/:owner/:repo/pulls/:number/threads/:thread_id/resolution
 * @route DELETE /api/v3/repos/:owner/:repo/pulls/:number/threads/:thread_id/resolution
 */
async function changeResolution(
  call: RestCall,
  owner: string,
  name: string,
  number: string,
  id: string,
  resolved: boolean,
): Promise<Response> {
  const [n, threadId] = [numberOf(number), numberOf(id)];
  const { deps } = await writing(call);
  return json(
    await Reviews.setResolution(deps, owner, name, n, threadId, resolved),
  );
}

/**
 * @route POST /api/v3/repos/:owner/:repo/pulls/:number/suggestions
 */
async function postSuggestions(
  call: RestCall,
  owner: string,
  name: string,
  number: string,
): Promise<Response> {
  const n = numberOf(number);
  const { deps, body } = await writing(call);
  return json(await Reviews.applySuggestions(deps, owner, name, n, body), 201);
}

/**
 * @route PUT /api/v3/repos/:owner/:repo/pulls/:number/auto-merge
 */
async function putAutoMerge(
  call: RestCall,
  owner: string,
  name: string,
  number: string,
): Promise<Response> {
  const n = numberOf(number);
  const { deps, body } = await writing(call);
  return json(await Reviews.setAutoMerge(deps, owner, name, n, body));
}

/**
 * @route DELETE /api/v3/repos/:owner/:repo/pulls/:number/auto-merge
 */
async function deleteAutoMerge(
  call: RestCall,
  owner: string,
  name: string,
  number: string,
): Promise<Response> {
  const n = numberOf(number);
  const { deps } = await writing(call);
  await Reviews.clearAutoMerge(deps, owner, name, n);
  return noContent();
}

export {
  changeResolution,
  deleteAutoMerge,
  deleteComment,
  deleteReaction,
  deleteReview,
  listReactions,
  listThreads,
  patchComment,
  postEvent,
  postReaction,
  postReviewComment,
  postSuggestions,
  putAutoMerge,
  putDismissal,
  putReview,
};
