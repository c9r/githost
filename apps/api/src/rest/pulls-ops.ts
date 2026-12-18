// REST v3's pull requests (docs/api/v3.md): list, read, edit and merge; reviews; line comments and
// replies; and the merge queue (ours: GitHub's is GraphQL's). Each is one @githost/rest function on
// the caller's seal; the Repo object decides who may. api checks only that a write has a caller,
// and adds GitHub's paging, Link, status codes and Location.
//
// Subrequests: the caller (CALLER_CALLS), then the rest function's own bound (its BOUNDS), each
// route's sum in routes.ts.
import { credentialed } from "@githost/rest/names";
import { HttpError } from "@githost/lib/http-error";
import type { Deps } from "@githost/rest/deps";
import * as Commits from "@githost/rest/commits";
import * as PullCode from "@githost/rest/pull-code";
import * as Pulls from "@githost/rest/pulls";
import {
  json,
  pageQueryOf,
  pageResponse,
  tellingLeftOut,
  wantsBodyHtml,
} from "./rest-http.ts";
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
  credentialed(deps);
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
  const deps = await depsOf(call, READ_METER);
  // GitHub's media types for the pull request as text (gh pr diff): the engine's bytes, streamed.
  const format = PullCode.textFormatOf(call.request.headers.get("accept"));
  if (format !== undefined) {
    let bytes;
    try {
      bytes = await PullCode.pullText(deps, owner, name, n, format);
    } catch (error) {
      // GitHub's 406 names what was too large, as a validation error does.
      if (error instanceof HttpError && error.type === "too_large")
        return json(
          {
            message: error.message,
            errors: [
              { resource: "PullRequest", field: "diff", code: "too_large" },
            ],
          },
          406,
        );
      throw error;
    }
    return new Response(bytes === null ? null : PullCode.streamOf(bytes), {
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  }
  return json(
    await Pulls.getPull(deps, owner, name, n, wantsBodyHtml(call.request)),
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
  const pull = await Pulls.editPull(deps, owner, name, n, body);
  return tellingLeftOut(json(pull), owner + "/" + name, [body["body"]]);
}

/**
 * @route POST /api/v3/repos/:owner/:repo/pulls/:number/requested_reviewers
 * @route DELETE /api/v3/repos/:owner/:repo/pulls/:number/requested_reviewers
 * GitHub answers the pull request: 201 for a request, 200 for a withdrawal.
 */
async function changeRequestedReviewers(
  call: RestCall,
  owner: string,
  name: string,
  number: string,
  mode: "add" | "remove",
): Promise<Response> {
  const n = numberOf(number);
  const { deps, body } = await writing(call);
  return json(
    await Pulls.requestReviewers(deps, owner, name, n, body, mode),
    mode === "add" ? 201 : 200,
  );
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
  const answer = await Pulls.mergePull(deps, owner, name, n, body);
  return json(answer.body, answer.status);
}

/** @route PUT /api/v3/repos/:owner/:repo/pulls/:number/update-branch */
async function putUpdateBranch(
  call: RestCall,
  owner: string,
  name: string,
  number: string,
): Promise<Response> {
  const n = numberOf(number);
  const { deps, body } = await writing(call);
  return json(await Pulls.updateBranch(deps, owner, name, n, body), 202);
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
  const review = await Pulls.createReview(deps, owner, name, n, body);
  const comments: readonly unknown[] = Array.isArray(body["comments"])
    ? body["comments"]
    : [];
  return tellingLeftOut(
    json(review),
    owner + "/" + name,
    review.state === "PENDING"
      ? []
      : [
          body["body"],
          ...comments.map((c): unknown =>
            typeof c === "object" && c !== null
              ? Reflect.get(c, "body")
              : undefined,
          ),
        ],
  );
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

/** @route GET /api/v3/repos/:owner/:repo/pulls/:number/reviews/:review_id */
async function getReview(
  call: RestCall,
  owner: string,
  name: string,
  number: string,
  id: string,
): Promise<Response> {
  const [n, reviewId] = [numberOf(number), numberOf(id)];
  const deps = await depsOf(call, READ_METER);
  return json(await Pulls.getReview(deps, owner, name, n, reviewId));
}

/** @route GET /api/v3/repos/:owner/:repo/pulls/:number/reviews/:review_id/comments */
async function listReviewComments(
  call: RestCall,
  owner: string,
  name: string,
  number: string,
  id: string,
): Promise<Response> {
  const [n, reviewId] = [numberOf(number), numberOf(id)];
  const deps = await depsOf(call, READ_METER);
  const page = await Pulls.listReviewCommentsOf(
    deps,
    owner,
    name,
    n,
    reviewId,
    pageQueryOf(call.url),
  );
  return pageResponse(deps.origin, call.url, page);
}

/** @route GET /api/v3/repos/:owner/:repo/pulls/comments */
async function listRepoComments(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  const page = await Pulls.listRepoReviewComments(
    deps,
    owner,
    name,
    pageQueryOf(call.url),
  );
  return pageResponse(deps.origin, call.url, page);
}

/** @route GET /api/v3/repos/:owner/:repo/pulls/comments/:comment_id */
async function getComment(
  call: RestCall,
  owner: string,
  name: string,
  id: string,
): Promise<Response> {
  const commentId = numberOf(id);
  const deps = await depsOf(call, READ_METER);
  return json(await Pulls.getReviewComment(deps, owner, name, commentId));
}

/** @route GET /api/v3/repos/:owner/:repo/pulls/:number/threads/:thread_id */
async function getThread(
  call: RestCall,
  owner: string,
  name: string,
  number: string,
  id: string,
): Promise<Response> {
  const [n, threadId] = [numberOf(number), numberOf(id)];
  const deps = await depsOf(call, READ_METER);
  return json(await Pulls.getThread(deps, owner, name, n, threadId));
}

/** @route GET /api/v3/repos/:owner/:repo/pulls/:number/merge: 204 merged, else 404, as GitHub. */
async function getMerged(
  call: RestCall,
  owner: string,
  name: string,
  number: string,
): Promise<Response> {
  const n = numberOf(number);
  const deps = await depsOf(call, READ_METER);
  if (!(await Pulls.isMerged(deps, owner, name, n))) throw notFound();
  return new Response(null, { status: 204 });
}

/** @route GET /api/v3/repos/:owner/:repo/pulls/:number/requested_reviewers */
async function getRequestedReviewers(
  call: RestCall,
  owner: string,
  name: string,
  number: string,
): Promise<Response> {
  const n = numberOf(number);
  const deps = await depsOf(call, READ_METER);
  const p = await Pulls.getPull(deps, owner, name, n);
  return json({ users: p.requested_reviewers, teams: p.requested_teams });
}

/**
 * GitHub's numbered page (`page`, `per_page`: default 30, at most 100), as a pull request's files
 * and commits page in the engine; 422 for one that isn't a whole number from 1.
 */
function numberedPageOf(url: URL): Commits.NumberedPage {
  const p = url.searchParams;
  const whole = (key: string, fallback: number): number => {
    const v = p.get(key);
    const n = v === null ? fallback : Number(v);
    if (!Number.isSafeInteger(n) || n < 1)
      throw new HttpError({
        status: 422,
        type: "validation",
        message: key + " must be a whole number from 1",
      });
    return n;
  };
  return {
    page: whole("page", 1),
    perPage: Math.min(whole("per_page", 30), 100),
  };
}

/** A numbered page as GitHub answers it: the items, and Link's next while another follows. */
function numberedResponse(
  origin: string,
  url: URL,
  q: Commits.NumberedPage,
  page: Commits.PullPage<unknown>,
): Response {
  if (!page.more) return json(page.items);
  const next = new URL(url.pathname + url.search, origin);
  next.searchParams.set("page", String(q.page + 1));
  next.searchParams.set("per_page", String(q.perPage));
  return json(page.items, 200, {
    Link: "<" + next.toString() + '>; rel="next"',
  });
}

/** @route GET /api/v3/repos/:owner/:repo/pulls/:number/files */
async function listFiles(
  call: RestCall,
  owner: string,
  name: string,
  number: string,
): Promise<Response> {
  const n = numberOf(number);
  const q = numberedPageOf(call.url);
  const deps = await depsOf(call, READ_METER);
  const page = await Commits.listPullFiles(deps, owner, name, n, q);
  return numberedResponse(deps.origin, call.url, q, page);
}

/** @route GET /api/v3/repos/:owner/:repo/pulls/:number/commits */
async function listCommits(
  call: RestCall,
  owner: string,
  name: string,
  number: string,
): Promise<Response> {
  const n = numberOf(number);
  const q = numberedPageOf(call.url);
  const deps = await depsOf(call, READ_METER);
  const page = await Commits.listPullCommits(deps, owner, name, n, q);
  return numberedResponse(deps.origin, call.url, q, page);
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
  return tellingLeftOut(json(c, 201, { Location: c.url }), owner + "/" + name, [
    body["body"],
  ]);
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
  return tellingLeftOut(json(c, 201, { Location: c.url }), owner + "/" + name, [
    body["body"],
  ]);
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

/** @route DELETE /api/v3/repos/:owner/:repo/pulls/:number/queue */
async function deleteQueue(
  call: RestCall,
  owner: string,
  name: string,
  number: string,
): Promise<Response> {
  const n = numberOf(number);
  const { deps } = await writing(call);
  await Pulls.dequeuePull(deps, owner, name, n);
  return new Response(null, { status: 204 });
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

/** @route GET /api/v3/repos/:owner/:repo/commits/:commit_sha/pulls */
async function getCommitPulls(
  call: RestCall,
  owner: string,
  name: string,
  ref: string,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  return json(await Pulls.listCommitPulls(deps, owner, name, ref));
}

export {
  changeRequestedReviewers,
  getCommitPulls,
  getComment,
  getMerged,
  getMergeQueue,
  getPull,
  getRequestedReviewers,
  getReview,
  getThread,
  listRepoComments,
  listReviewComments,
  listComments,
  listCommits,
  listFiles,
  listPulls,
  listReviews,
  numberOf,
  patchPull,
  postComment,
  postReply,
  postReview,
  putMerge,
  putUpdateBranch,
  deleteQueue,
  putQueue,
  writing,
};
