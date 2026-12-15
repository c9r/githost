// REST v3's issues, comments, reactions, labels and milestones (docs/api/v3.md): each one
// @githost/rest function on the caller's seal. Who may open, edit, comment or react is the Repo
// object's decision on the seal; api checks only that a write has a caller, and adds GitHub's
// status codes, Location and ETag.
//
// Subrequests: the caller (CALLER_CALLS), then the rest function's own bound (its BOUNDS), each
// route's sum in routes.ts.
import { HttpError } from "@githost/lib/http-error";
import type { Deps } from "@githost/rest/deps";
import * as Issues from "@githost/rest/issues";
import {
  READ_METER,
  WRITE_METER,
  bodyOf,
  depsOf,
  type RestCall,
} from "./rest-ops.ts";
import {
  etagOf,
  json,
  notModified,
  notModifiedResponse,
  pageQueryOf,
  pageResponse,
} from "./rest-http.ts";

const notFound = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "Not Found" });

/** A path's number (an issue's, a comment's): 404 for anything else, as GitHub answers. */
function numberOf(segment: string): number {
  const n = Number(segment);
  if (!/^[1-9]\d{0,15}$/.test(segment) || !Number.isSafeInteger(n))
    throw notFound();
  return n;
}

/** A write's deps and body: 401 for a stranger, before the body is read. */
async function writing(
  call: RestCall,
): Promise<{ readonly deps: Deps; readonly body: Issues.Body }> {
  const deps = await depsOf(call, WRITE_METER);
  if (deps.viewer === undefined)
    throw new HttpError({
      status: 401,
      type: "unauthenticated",
      message: "Requires authentication",
    });
  return { deps, body: await bodyOf(call.request) };
}

/** @route POST /api/v3/repos/:owner/:repo/issues */
async function postIssue(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const { deps, body } = await writing(call);
  const issue = await Issues.createIssue(deps, owner, name, body);
  return json(issue, 201, { Location: issue.url });
}

/** @route GET /api/v3/repos/:owner/:repo/issues/:number */
async function getIssue(
  call: RestCall,
  owner: string,
  name: string,
  number: string,
): Promise<Response> {
  const n = numberOf(number);
  const issue = await Issues.getIssue(
    await depsOf(call, READ_METER),
    owner,
    name,
    n,
  );
  // A comment counts as a change even where Repo keeps updated_at as the issue's own.
  const etag = etagOf(issue.updated_at + "." + String(issue.comments));
  if (notModified(call.request, etag)) return notModifiedResponse(etag);
  return json(issue, 200, { ETag: etag });
}

/** @route PATCH /api/v3/repos/:owner/:repo/issues/:number */
async function patchIssue(
  call: RestCall,
  owner: string,
  name: string,
  number: string,
): Promise<Response> {
  const n = numberOf(number);
  const { deps, body } = await writing(call);
  return json(await Issues.editIssue(deps, owner, name, n, body), 200);
}

/** @route GET /api/v3/repos/:owner/:repo/issues/:number/comments */
async function listComments(
  call: RestCall,
  owner: string,
  name: string,
  number: string,
): Promise<Response> {
  const n = numberOf(number);
  const deps = await depsOf(call, READ_METER);
  const page = await Issues.listComments(
    deps,
    owner,
    name,
    n,
    pageQueryOf(call.url),
  );
  return pageResponse(deps.origin, call.url, page);
}

/** @route POST /api/v3/repos/:owner/:repo/issues/:number/comments */
async function postComment(
  call: RestCall,
  owner: string,
  name: string,
  number: string,
): Promise<Response> {
  const n = numberOf(number);
  const { deps, body } = await writing(call);
  const comment = await Issues.createComment(deps, owner, name, n, body);
  return json(comment, 201, { Location: comment.url });
}

/**
 * @route POST /api/v3/repos/:owner/:repo/issues/:number/reactions
 * @route POST /api/v3/repos/:owner/:repo/issues/comments/:id/reactions
 */
async function postReaction(
  call: RestCall,
  owner: string,
  name: string,
  subject: "issue" | "issue-comment",
  id: string,
): Promise<Response> {
  const n = numberOf(id);
  const { deps, body } = await writing(call);
  return json(
    await Issues.createReaction(deps, owner, name, subject, n, body),
    201,
  );
}

/** @route POST /api/v3/repos/:owner/:repo/labels */
async function postLabel(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const { deps, body } = await writing(call);
  const label = await Issues.createLabel(deps, owner, name, body);
  return json(label, 201, { Location: label.url });
}

/** @route POST /api/v3/repos/:owner/:repo/milestones */
async function postMilestone(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const { deps, body } = await writing(call);
  const milestone = await Issues.createMilestone(deps, owner, name, body);
  return json(milestone, 201, { Location: milestone.url });
}

export {
  getIssue,
  listComments,
  patchIssue,
  postComment,
  postIssue,
  postLabel,
  postMilestone,
  postReaction,
};
