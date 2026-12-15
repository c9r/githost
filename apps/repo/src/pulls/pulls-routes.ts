// The pulls aspect's routes, within the repository's object `r<repoId>` (a draft for plat-actors'
// review, before the handlers). A pull request's title, body, labels, state and conversation are
// its issue part, served by the issues routes with its number. Merging, auto-merge and the queue
// are the merge aspect's routes (next stage).
//
// Bounds, as issues-routes.ts: can() once (at most 1), then one transaction here. The front
// resolves branches to oids before POST /pulls and PATCH's base: from this repository's refs in the
// same object, read by the handler (0), or for a fork's head, by the front's call to the fork's
// object, counted on the front's route. A diff hunk for a line comment comes from the engine
// through the front as well, so these routes stay at 1.
import {
  anonymous,
  job,
  principal,
  type Route,
} from "@githost/lib/route-table";

const read = [anonymous, principal, job];
const write = [principal, job];

const PULLS_ROUTES: readonly Route[] = [
  {
    aspect: "pulls",
    method: "GET",
    path: "/pulls",
    accepts: read,
    subrequests: 1,
    summary:
      "A page of pull requests: state, head (repoId and ref), base, sort, direction, cursor, limit (at most 100).",
  },
  {
    aspect: "pulls",
    method: "POST",
    path: "/pulls",
    accepts: write,
    subrequests: 1,
    summary:
      "Open a pull request (pulls:write): its issue part takes the next number. Refused for the same head and base twice, and past 100 open pulls per head branch. 201 with Pulls.Val.",
  },
  {
    aspect: "pulls",
    method: "GET",
    path: "/pulls/:number",
    accepts: read,
    subrequests: 3,
    summary:
      "A pull request, its issue part, sessions, and (once merge lands) auto-merge and queue entry.",
  },
  {
    aspect: "pulls",
    method: "GET",
    path: "/pulls/:number/page",
    accepts: read,
    subrequests: 3,
    summary:
      "The pull page's one read: the pull, the first page of its timeline with reviews, its threads, the caller's permission and own pending review. Shape settled with plat-web.",
  },
  {
    aspect: "pulls",
    method: "PATCH",
    path: "/pulls/:number",
    accepts: write,
    subrequests: 1,
    summary:
      "Edit: title, body and state through the issue part's rules; base, draft and maintainer edits for the author or write. Prior values are kept.",
  },
  {
    aspect: "pulls",
    method: "POST",
    path: "/pulls/:number/requested_reviewers",
    accepts: write,
    subrequests: 1,
    summary:
      "Request reviews from accounts and teams (the author or triage; at most 15 at once; never the author).",
  },
  {
    aspect: "pulls",
    method: "DELETE",
    path: "/pulls/:number/requested_reviewers",
    accepts: write,
    subrequests: 1,
    summary: "Withdraw review requests. The prior set is kept.",
  },
  {
    aspect: "pulls",
    method: "GET",
    path: "/pulls/:number/reviews",
    accepts: read,
    subrequests: 1,
    summary: "A page of submitted reviews, oldest first. Never a pending one.",
  },
  {
    aspect: "pulls",
    method: "POST",
    path: "/pulls/:number/reviews",
    accepts: write,
    subrequests: 1,
    summary:
      "Review (pulls:review): with an event, submitted with its line comments; without, the caller's pending review. An author can't approve or request changes on their own.",
  },
  {
    aspect: "pulls",
    method: "GET",
    path: "/pulls/:number/reviews/pending",
    accepts: [principal],
    subrequests: 1,
    summary: "The caller's own pending review and its draft comments, or 404.",
  },
  {
    aspect: "pulls",
    method: "POST",
    path: "/pulls/:number/reviews/pending/comments",
    accepts: [principal],
    subrequests: 1,
    summary: "Add a draft comment to the caller's pending review.",
  },
  {
    aspect: "pulls",
    method: "POST",
    path: "/pulls/:number/reviews/pending/events",
    accepts: [principal],
    subrequests: 1,
    summary:
      "Submit the caller's pending review with an event; it and its comments keep their ids.",
  },
  {
    aspect: "pulls",
    method: "DELETE",
    path: "/pulls/:number/reviews/pending",
    accepts: [principal],
    subrequests: 1,
    summary:
      "Discard the caller's pending review: kept for the window, restorable by them only. 204.",
  },
  {
    aspect: "pulls",
    method: "PUT",
    path: "/pulls/:number/reviews/:reviewId",
    accepts: write,
    subrequests: 1,
    summary: "Edit a review's body (its author). The prior body is kept.",
  },
  {
    aspect: "pulls",
    method: "PUT",
    path: "/pulls/:number/reviews/:reviewId/dismissals",
    accepts: write,
    subrequests: 1,
    summary:
      "Dismiss an approval or change request, with a message (write). The decision is recomputed; restorable.",
  },
  {
    aspect: "pulls",
    method: "GET",
    path: "/pulls/:number/comments",
    accepts: read,
    subrequests: 1,
    summary: "A page of the pull's review comments, oldest first.",
  },
  {
    aspect: "pulls",
    method: "POST",
    path: "/pulls/:number/comments",
    accepts: write,
    subrequests: 1,
    summary:
      "A line comment at the head, or a reply (`inReplyTo`) in a thread, outside a review. 201.",
  },
  {
    aspect: "pulls",
    method: "GET",
    path: "/pulls/:number/threads",
    accepts: read,
    subrequests: 1,
    summary:
      "A page of the pull's threads, each with its live comments (at most 100), resolution and whether it's outdated.",
  },
  {
    aspect: "pulls",
    method: "PATCH",
    path: "/pulls/comments/:commentId",
    accepts: write,
    subrequests: 1,
    summary:
      "Edit a review comment (its author or triage). The prior body is kept.",
  },
  {
    aspect: "pulls",
    method: "DELETE",
    path: "/pulls/comments/:commentId",
    accepts: write,
    subrequests: 1,
    summary:
      "Delete a review comment (its author or triage): hidden at once, restorable for the window. 204.",
  },
  {
    aspect: "pulls",
    method: "PUT",
    path: "/pulls/comments/:commentId/resolution",
    accepts: write,
    subrequests: 1,
    summary:
      "Resolve or unresolve (`{resolved}`) the thread a comment is in: the pull's author or write. 204.",
  },
  {
    aspect: "pulls",
    method: "GET",
    path: "/commits/:oid/pulls",
    accepts: read,
    subrequests: 1,
    summary:
      "The pull requests a commit was a head of or merged as: the commit page's list (at most 100).",
  },
  {
    aspect: "pulls",
    method: "GET",
    path: "/pulls/versions",
    accepts: [principal],
    subrequests: 1,
    summary:
      "A thing's prior versions, newest first (`thing`: review/40, review-comment/7, thread/7, pending/41, pull/3/base…). A discarded pending review's versions show only to its author.",
  },
  {
    aspect: "pulls",
    method: "POST",
    path: "/pulls/versions/restore",
    accepts: [principal],
    subrequests: 1,
    summary:
      "Restore `{thingId, version}` under the same rules as the change it undoes; a new version, never a rewrite.",
  },
];

export { PULLS_ROUTES };
