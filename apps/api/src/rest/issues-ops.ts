// REST v3's issues, comments, reactions, labels and milestones (docs/api/v3.md): each one
// @githost/rest function on the caller's seal. Who may open, edit, comment or react is the Repo
// object's decision on the seal; api checks only that a write has a caller, and adds GitHub's
// status codes, Location and ETag.
//
// Subrequests: the caller (CALLER_CALLS), then the rest function's own bound (its BOUNDS), each
// route's sum in routes.ts.
import { credentialed } from "@githost/rest/names";
import { HttpError } from "@githost/lib/http-error";
import type { Deps } from "@githost/rest/deps";
import * as Collaborators from "@githost/rest/collaborators";
import * as Issues from "@githost/rest/issues";
import { simpleUser } from "@githost/github-shapes/users";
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
  tellingLeftOut,
  bodyMediaOf,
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
  credentialed(deps);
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
  return tellingLeftOut(
    json(issue, 201, { Location: issue.url }),
    owner + "/" + name,
    [body["body"]],
  );
}

/** @route GET /api/v3/repos/:owner/:repo/issues/:number */
async function getIssue(
  call: RestCall,
  owner: string,
  name: string,
  number: string,
): Promise<Response> {
  const n = numberOf(number);
  const media = bodyMediaOf(call.request);
  const issue = await Issues.getIssue(
    await depsOf(call, READ_METER),
    owner,
    name,
    n,
    media,
  );
  // A comment counts as a change even where Repo keeps updated_at as the issue's own; the
  // rendered answer is another representation.
  const etag = etagOf(
    issue.updated_at +
      "." +
      String(issue.comments) +
      (media === "raw" ? "" : "." + media),
  );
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
  const issue = await Issues.editIssue(deps, owner, name, n, body);
  return tellingLeftOut(json(issue, 200), owner + "/" + name, [body["body"]]);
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
    bodyMediaOf(call.request),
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
  return tellingLeftOut(
    json(comment, 201, { Location: comment.url }),
    owner + "/" + name,
    [body["body"]],
  );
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
  const r = await Issues.createReaction(deps, owner, name, subject, n, body);
  return json(r.reaction, r.created ? 201 : 200);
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

/** A read's deps. */
const reading = (call: RestCall): Promise<Deps> => depsOf(call, READ_METER);

/** A delete's deps: 401 for a stranger. */
async function deleting(call: RestCall): Promise<Deps> {
  return (await writing(call)).deps;
}

const noContent = (): Response => new Response(null, { status: 204 });

/**
 * A labels body: GitHub takes `{labels: [...]}` or the list itself (names or `{name}`s). An array
 * body is read here, as bodyOf takes only objects.
 */
async function labelsBodyOf(call: RestCall): Promise<{
  readonly deps: Deps;
  readonly body: Issues.Body;
}> {
  const deps = await depsOf(call, WRITE_METER);
  credentialed(deps);
  const text = await call.request.text();
  let value: unknown = undefined;
  try {
    value = text.trim() === "" ? {} : JSON.parse(text);
  } catch {
    value = undefined;
  }
  if (Array.isArray(value)) return { deps, body: { labels: value } };
  if (typeof value !== "object" || value === null)
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "Problems parsing JSON",
    });
  return { deps, body: { ...value } };
}

/** @route GET /api/v3/repos/:owner/:repo/issues */
async function listIssues(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const deps = await reading(call);
  const p = call.url.searchParams;
  const page = await Issues.listIssues(deps, owner, name, {
    ...pageQueryOf(call.url),
    state: p.get("state"),
    labels: p.get("labels"),
    assignee: p.get("assignee"),
    creator: p.get("creator"),
    mentioned: p.get("mentioned"),
    type: p.get("type"),
    milestone: p.get("milestone"),
    since: p.get("since"),
    sort: p.get("sort"),
    direction: p.get("direction"),
  });
  return pageResponse(deps.origin, call.url, page);
}

/** @route GET /api/v3/repos/:owner/:repo/issues/comments */
async function listRepoComments(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const deps = await reading(call);
  const page = await Issues.listRepoComments(
    deps,
    owner,
    name,
    pageQueryOf(call.url),
    call.url.searchParams.get("since"),
  );
  return pageResponse(deps.origin, call.url, page);
}

/**
 * @route GET /api/v3/repos/:owner/:repo/issues/comments/:comment_id
 * @route PATCH /api/v3/repos/:owner/:repo/issues/comments/:comment_id
 * @route DELETE /api/v3/repos/:owner/:repo/issues/comments/:comment_id
 */
async function commentRoute(
  call: RestCall,
  method: string,
  owner: string,
  name: string,
  id: string,
): Promise<Response> {
  const n = numberOf(id);
  if (method === "GET")
    return json(
      await Issues.getComment(
        await reading(call),
        owner,
        name,
        n,
        bodyMediaOf(call.request),
      ),
    );
  if (method === "PATCH") {
    const { deps, body } = await writing(call);
    return json(await Issues.editComment(deps, owner, name, n, body));
  }
  await Issues.deleteComment(await deleting(call), owner, name, n);
  return noContent();
}

/**
 * @route GET /api/v3/repos/:owner/:repo/issues/:number/reactions
 * @route GET /api/v3/repos/:owner/:repo/issues/comments/:comment_id/reactions
 */
async function listReactions(
  call: RestCall,
  owner: string,
  name: string,
  subject: "issue" | "issue-comment",
  id: string,
): Promise<Response> {
  const n = numberOf(id);
  const deps = await reading(call);
  const page = await Issues.listReactions(
    deps,
    owner,
    name,
    subject,
    n,
    call.url.searchParams.get("content"),
    pageQueryOf(call.url),
  );
  return pageResponse(deps.origin, call.url, page);
}

/**
 * @route DELETE /api/v3/repos/:owner/:repo/issues/:number/reactions/:reaction_id
 * @route DELETE /api/v3/repos/:owner/:repo/issues/comments/:comment_id/reactions/:reaction_id
 */
async function deleteReaction(
  call: RestCall,
  owner: string,
  name: string,
  subject: "issue" | "issue-comment",
  id: string,
  reaction: string,
): Promise<Response> {
  const n = numberOf(id);
  const r = numberOf(reaction);
  await Issues.deleteReaction(await deleting(call), owner, name, subject, n, r);
  return noContent();
}

/**
 * @route GET /api/v3/repos/:owner/:repo/issues/:number/labels
 * @route POST /api/v3/repos/:owner/:repo/issues/:number/labels
 * @route PUT /api/v3/repos/:owner/:repo/issues/:number/labels
 * @route DELETE /api/v3/repos/:owner/:repo/issues/:number/labels
 */
async function issueLabelsRoute(
  call: RestCall,
  method: string,
  owner: string,
  name: string,
  number: string,
): Promise<Response> {
  const n = numberOf(number);
  if (method === "GET")
    return json(
      await Issues.listIssueLabels(await reading(call), owner, name, n),
    );
  if (method === "DELETE") {
    await Issues.setIssueLabels(
      await deleting(call),
      owner,
      name,
      n,
      "clear",
      {},
    );
    return noContent();
  }
  const { deps, body } = await labelsBodyOf(call);
  return json(
    await Issues.setIssueLabels(
      deps,
      owner,
      name,
      n,
      method === "POST" ? "add" : "replace",
      body,
    ),
  );
}

/** @route DELETE /api/v3/repos/:owner/:repo/issues/:number/labels/:name */
async function deleteIssueLabel(
  call: RestCall,
  owner: string,
  name: string,
  number: string,
  label: string,
): Promise<Response> {
  const n = numberOf(number);
  return json(
    await Issues.removeIssueLabel(await deleting(call), owner, name, n, label),
  );
}

/**
 * @route POST /api/v3/repos/:owner/:repo/issues/:number/assignees
 * @route DELETE /api/v3/repos/:owner/:repo/issues/:number/assignees
 */
async function assigneesRoute(
  call: RestCall,
  method: string,
  owner: string,
  name: string,
  number: string,
): Promise<Response> {
  const n = numberOf(number);
  const { deps, body } = await writing(call);
  const add = method === "POST";
  return json(
    await Issues.assignIssue(
      deps,
      owner,
      name,
      n,
      add ? "add" : "remove",
      body,
    ),
    add ? 201 : 200,
  );
}

/** @route GET /api/v3/repos/:owner/:repo/issues/:number/sub_issues */
async function listSubIssues(
  call: RestCall,
  owner: string,
  name: string,
  number: string,
): Promise<Response> {
  const n = numberOf(number);
  const deps = await depsOf(call, READ_METER);
  const page = await Issues.listSubIssues(
    deps,
    owner,
    name,
    n,
    pageQueryOf(call.url),
  );
  return pageResponse(deps.origin, call.url, page);
}

/** @route GET /api/v3/repos/:owner/:repo/issues/:number/parent */
async function getParent(
  call: RestCall,
  owner: string,
  name: string,
  number: string,
): Promise<Response> {
  const n = numberOf(number);
  const deps = await depsOf(call, READ_METER);
  return json(await Issues.getParent(deps, owner, name, n));
}

/**
 * @route GET /api/v3/repos/:owner/:repo/issues/:number/dependencies/blocked_by
 * @route GET /api/v3/repos/:owner/:repo/issues/:number/dependencies/blocking
 */
async function listDependencies(
  call: RestCall,
  owner: string,
  name: string,
  number: string,
  side: "blocked_by" | "blocking",
): Promise<Response> {
  const n = numberOf(number);
  const deps = await depsOf(call, READ_METER);
  const page = await Issues.listDependencies(
    deps,
    owner,
    name,
    n,
    side,
    pageQueryOf(call.url),
  );
  return pageResponse(deps.origin, call.url, page);
}

/** @route POST /api/v3/repos/:owner/:repo/issues/:number/dependencies/blocked_by */
async function addBlockedBy(
  call: RestCall,
  owner: string,
  name: string,
  number: string,
): Promise<Response> {
  const n = numberOf(number);
  const { deps, body } = await writing(call);
  return json(await Issues.addBlockedBy(deps, owner, name, n, body), 201);
}

/** @route DELETE /api/v3/repos/:owner/:repo/issues/:number/dependencies/blocked_by/:issue_id */
async function removeBlockedBy(
  call: RestCall,
  owner: string,
  name: string,
  number: string,
  by: string,
): Promise<Response> {
  const n = numberOf(number);
  const m = numberOf(by);
  const { deps } = await writing(call);
  return json(await Issues.removeBlockedBy(deps, owner, name, n, m));
}

/**
 * @route POST /api/v3/repos/:owner/:repo/issues/:number/sub_issues
 * @route DELETE /api/v3/repos/:owner/:repo/issues/:number/sub_issue
 * @route PATCH /api/v3/repos/:owner/:repo/issues/:number/sub_issues/priority
 */
async function subIssueRoute(
  call: RestCall,
  how: "add" | "remove" | "reprioritize",
  owner: string,
  name: string,
  number: string,
): Promise<Response> {
  const n = numberOf(number);
  const { deps, body } = await writing(call);
  if (how === "add")
    return json(await Issues.addSubIssue(deps, owner, name, n, body), 201);
  if (how === "remove")
    return json(await Issues.removeSubIssue(deps, owner, name, n, body));
  return json(await Issues.reprioritizeSubIssue(deps, owner, name, n, body));
}

/** @route POST /api/v3/repos/:owner/:repo/issues/import */
async function importRoute(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const { deps, body } = await writing(call);
  const { issue, status } = await Issues.importIssue(deps, owner, name, body);
  return json(issue, status);
}

/**
 * @route PUT /api/v3/repos/:owner/:repo/issues/:number/lock
 * @route DELETE /api/v3/repos/:owner/:repo/issues/:number/lock
 */
async function lockRoute(
  call: RestCall,
  method: string,
  owner: string,
  name: string,
  number: string,
): Promise<Response> {
  const n = numberOf(number);
  const { deps, body } = await writing(call);
  await Issues.lockIssue(deps, owner, name, n, method === "PUT", body);
  return noContent();
}

/**
 * @route GET /api/v3/repos/:owner/:repo/issues/:number/events
 * @route GET /api/v3/repos/:owner/:repo/issues/:number/timeline
 */
async function listHistory(
  call: RestCall,
  owner: string,
  name: string,
  number: string,
  which: "events" | "timeline",
): Promise<Response> {
  const n = numberOf(number);
  const deps = await reading(call);
  const q = pageQueryOf(call.url);
  return which === "events"
    ? pageResponse(
        deps.origin,
        call.url,
        await Issues.listEvents(deps, owner, name, n, q),
      )
    : pageResponse(
        deps.origin,
        call.url,
        await Issues.listTimeline(deps, owner, name, n, q),
      );
}

/** @route GET /api/v3/repos/:owner/:repo/labels */
async function listLabels(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const deps = await reading(call);
  return pageResponse(
    deps.origin,
    call.url,
    await Issues.listLabels(deps, owner, name, pageQueryOf(call.url)),
  );
}

/**
 * @route GET /api/v3/repos/:owner/:repo/labels/:name
 * @route PATCH /api/v3/repos/:owner/:repo/labels/:name
 * @route DELETE /api/v3/repos/:owner/:repo/labels/:name
 */
async function labelRoute(
  call: RestCall,
  method: string,
  owner: string,
  name: string,
  label: string,
): Promise<Response> {
  if (method === "GET")
    return json(await Issues.getLabel(await reading(call), owner, name, label));
  if (method === "PATCH") {
    const { deps, body } = await writing(call);
    return json(await Issues.editLabel(deps, owner, name, label, body));
  }
  await Issues.deleteLabel(await deleting(call), owner, name, label);
  return noContent();
}

/** @route GET /api/v3/repos/:owner/:repo/milestones */
async function listMilestones(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const deps = await reading(call);
  return pageResponse(
    deps.origin,
    call.url,
    await Issues.listMilestones(
      deps,
      owner,
      name,
      call.url.searchParams.get("state"),
      pageQueryOf(call.url),
    ),
  );
}

/**
 * @route GET /api/v3/repos/:owner/:repo/milestones/:number
 * @route PATCH /api/v3/repos/:owner/:repo/milestones/:number
 * @route DELETE /api/v3/repos/:owner/:repo/milestones/:number
 */
async function milestoneRoute(
  call: RestCall,
  method: string,
  owner: string,
  name: string,
  number: string,
): Promise<Response> {
  const n = numberOf(number);
  if (method === "GET")
    return json(await Issues.getMilestone(await reading(call), owner, name, n));
  if (method === "PATCH") {
    const { deps, body } = await writing(call);
    return json(await Issues.editMilestone(deps, owner, name, n, body));
  }
  await Issues.deleteMilestone(await deleting(call), owner, name, n);
  return noContent();
}

/**
 * @route GET /api/v3/repos/:owner/:repo/assignees
 * Who may be assigned: the repository's people with triage or more, a page at a time, from the
 * owner's Tenant (its collaborators list, which asks a signed-in caller).
 */
async function listAssignees(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const deps = await reading(call);
  const page = await Collaborators.listCollaborators(deps, owner, name, {
    ...pageQueryOf(call.url),
    affiliation: "all",
  });
  const items = page.items
    .filter((c) => c.permissions.triage)
    .map((c) => simpleUser(deps.origin, c));
  return pageResponse(deps.origin, call.url, { items, next: page.next });
}

export {
  assigneesRoute,
  commentRoute,
  deleteIssueLabel,
  deleteReaction,
  issueLabelsRoute,
  labelRoute,
  listAssignees,
  listHistory,
  listIssues,
  listLabels,
  listMilestones,
  listReactions,
  listRepoComments,
  importRoute,
  lockRoute,
  milestoneRoute,
  getIssue,
  listComments,
  listSubIssues,
  getParent,
  subIssueRoute,
  listDependencies,
  addBlockedBy,
  removeBlockedBy,
  patchIssue,
  postComment,
  postIssue,
  postLabel,
  postMilestone,
  postReaction,
};
