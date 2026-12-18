// The pulls aspect's routes, within the repository's object `r<repoId>` (a draft for plat-actors'
// review, before the handlers). A pull request's title, body, labels, state and conversation are
// its issue part, served by the issues routes with its number. The merge box and auto-merge are the
// merge aspect's routes (merge-routes.ts), under the same /pulls/:number; the queue comes next.
//
// Path parameters written `:name(\d+)` match digits only (route-guard.ts), so `/pulls/versions` and
// `/pulls/comments/…` can't fall into `/pulls/:number`.
//
// TODO: PUT /pulls/:number/merge and PUT /pulls/:number/update-branch run the engine and then the
// ref update on POST /commits' path (RepoService, with hooks): plat-actors adds them to this table
// with their real bounds. GET /pulls/:number/files and GET /pulls/:number/commits are code reads,
// the engine's through plat-pack's code aspect; they join the table when that aspect serves them.
//
// Bounds, as issues-routes.ts: can() once (at most 1), then one transaction here. Asking for reviews
// also asks the Tenant whether each reviewer may be asked (1). The front
// resolves branches to oids before POST /pulls and PATCH's base: from this repository's refs in the
// same object, read by the handler (0), or for a fork's head, by the front's call to the fork's
// object, counted on the front's route. A new line comment's diff hunk is the engine's, asked here
// (pulls-hunks.ts): those three routes take 2 more.
import {
  anonymous,
  FRONTS,
  job,
  principal,
  service,
  type Route,
} from "@githost/lib/route-table";

/** A front (api, mcp, web) calling for the caller on its seal: S(front, "collab"). */
const COLLAB = service(FRONTS, "collab");

const read = [anonymous, principal, job, COLLAB];
const write = [principal, job, COLLAB];

const PULLS_ROUTES: readonly Route[] = [
  {
    aspect: "pulls",
    method: "GET",
    path: "/pulls",
    accepts: read,
    subrequests: 2,
    summary:
      "A page of pull requests, with open and closed counts under the same filters (Issues.List): state, head (repoId and ref), base, numbers (these alone, at most 100), sort, direction, cursor, limit (at most 100). With `status=true`, at most 30 a page, each row's `status` too: the merge gate's state, its reviews' decision, auto-merge, checks as counts and each reviewer's standing review. Each row carries its head's checks (rolled up, and the failing ones, required first) to a caller with checks:read (1), else null.",
  },
  {
    aspect: "pulls",
    method: "GET",
    path: "/pulls/heads",
    accepts: read,
    subrequests: 1,
    summary:
      "The open pull requests from this repository's branches named in `refs` (comma-separated, at most 100), by branch then number, at most 100 in all: the branches page's one read. {items: Pulls.Stored[]}.",
  },
  {
    aspect: "pulls",
    method: "POST",
    path: "/pulls",
    accepts: write,
    subrequests: 3,
    summary:
      "Open a pull request (pulls:write, 1): its issue part takes the next number. Refused for the same head and base twice, and past 100 open pulls per head branch. A head in another repository must be in this one's fork network and readable by the caller, its branch there existing at the oid given (taken from it when none is): its head says so (forks/lend, 1), else 422, or 409 when the branch moved. Teams it mentions are expanded (1). 201 with Pulls.Val.",
  },
  {
    aspect: "pulls",
    method: "GET",
    path: "/pulls/:number(\\d+)",
    accepts: read,
    subrequests: 3,
    summary:
      "A pull request (Pulls.Val): its issue part, sessions, its auto-merge, and whether its base merges through a queue (its entry once the queue lands). An agent's auto-merge or place in a merge queue, once it's stopped, is put down first (its home asked, ≤2).",
  },
  {
    aspect: "pulls",
    method: "GET",
    path: "/pulls/:number(\\d+)/view",
    accepts: read,
    subrequests: 4,
    summary:
      "A pull request as an API client's one look reads it (Pulls.View, pulls:read, 1): the pull as GET /pulls/:n answers it, its first 100 reviews, its first and last 100 comments, its head's checks rolled up with a page of contexts from `checks_cursor` (Ci.Rollup; null without checks:read, 1), and its base branch's required contexts. An agent's auto-merge or place in a merge queue, once it's stopped, is put down first (its home asked, ≤2).",
  },
  {
    aspect: "pulls",
    method: "GET",
    path: "/pulls/:number(\\d+)/page",
    accepts: read,
    subrequests: 3,
    summary:
      "The pull page's one read (Pulls.PageRead): the pull, the viewer's allowances (the issue's and the review controls'), the issue part's timeline window with the reviews it names (`timeline_from` for a middle slice), each reviewer's standing review (≤100, newest first, with the total), the first threads, the caller's own pending review, and the label and milestone pickers. An agent's auto-merge or place in a merge queue, once it's stopped, is put down first (its home asked, ≤2).",
  },
  {
    aspect: "pulls",
    method: "PATCH",
    path: "/pulls/:number(\\d+)",
    accepts: write,
    subrequests: 2,
    summary:
      "Edit: title, body and state through the issue part's rules; base, draft and maintainer edits for the author or write. Prior values are kept. Teams a new body newly mentions are expanded (1).",
  },
  {
    aspect: "pulls",
    method: "POST",
    path: "/pulls/:number(\\d+)/requested_reviewers",
    accepts: write,
    subrequests: 2,
    summary:
      "Request reviews from accounts and teams (the author or triage; at most 15 at once; never the author).",
  },
  {
    aspect: "pulls",
    method: "DELETE",
    path: "/pulls/:number(\\d+)/requested_reviewers",
    accepts: write,
    subrequests: 1,
    summary: "Withdraw review requests. The prior set is kept.",
  },
  {
    aspect: "pulls",
    method: "GET",
    path: "/pulls/:number(\\d+)/reviews",
    accepts: read,
    subrequests: 1,
    summary:
      "A page of submitted reviews, oldest first, or newest first with ?order=desc. Never a pending one.",
  },
  {
    aspect: "pulls",
    method: "POST",
    path: "/pulls/:number(\\d+)/reviews",
    accepts: write,
    subrequests: 4,
    summary:
      "Review (pulls:review): with an event, submitted with its line comments; without, the caller's pending review. An author can't approve or request changes on their own. can() 1, then for its line comments' diff hunks a fork head's loan ≤1 and the engine ≤1. Teams it mentions are expanded (1).",
  },
  {
    aspect: "pulls",
    method: "GET",
    path: "/pulls/:number(\\d+)/reviews/pending",
    accepts: [principal, COLLAB],
    subrequests: 1,
    summary: "The caller's own pending review and its draft comments, or 404.",
  },
  {
    aspect: "pulls",
    method: "POST",
    path: "/pulls/:number(\\d+)/reviews/pending/comments",
    accepts: [principal, COLLAB],
    subrequests: 3,
    summary:
      "Add a draft comment to the caller's pending review, with its diff hunk (can() 1, a fork head's loan ≤1, the engine 1).",
  },
  {
    aspect: "pulls",
    method: "PATCH",
    path: "/pulls/:number(\\d+)/reviews/pending/comments/:commentId(\\d+)",
    accepts: [principal, COLLAB],
    subrequests: 1,
    summary:
      "Change a draft comment's body ({body}) in the caller's pending review; 404 for one that isn't in it. Pulls.PendingReviewVal.",
  },
  {
    aspect: "pulls",
    method: "DELETE",
    path: "/pulls/:number(\\d+)/reviews/pending/comments/:commentId(\\d+)",
    accepts: [principal, COLLAB],
    subrequests: 1,
    summary:
      "Remove a draft comment from the caller's pending review; 404 for one that isn't in it. Pulls.PendingReviewVal.",
  },
  {
    aspect: "pulls",
    method: "POST",
    path: "/pulls/:number(\\d+)/suggestions",
    accepts: [principal, COLLAB],
    subrequests: 14,
    summary:
      "Apply review comments' suggestion blocks ({comments: [ids, ≤50], commit_message?}) as one commit on the head branch by the caller (contents:write on it), the suggesters co-authors. 201 {sha, applied, revision}; 409 the head moved or a file changed since an older comment; 422 an outdated, old-side (or starting there) or suggestion-less comment, overlapping lines, a head in another repository, a commit_message over 10,000 characters. An empty block deletes the lines; a CRLF file keeps CRLF. The pull follows its head as on a push. can() 1, the engine's blobs ≤4, the directory 1, then commitFiles' reserve 1, login ≤1 and one try's ≤5 (a head that moved meanwhile refuses a second).",
  },
  {
    aspect: "pulls",
    method: "POST",
    path: "/pulls/:number(\\d+)/reviews/pending/events",
    accepts: [principal, COLLAB],
    subrequests: 2,
    summary:
      "Submit the caller's pending review with an event; it and its comments keep their ids. Teams it mentions are expanded (1).",
  },
  {
    aspect: "pulls",
    method: "DELETE",
    path: "/pulls/:number(\\d+)/reviews/pending",
    accepts: [principal, COLLAB],
    subrequests: 1,
    summary:
      "Discard the caller's pending review: kept for the window, restorable by them only. 204.",
  },
  {
    aspect: "pulls",
    method: "GET",
    path: "/pulls/:number(\\d+)/reviews/:reviewId(\\d+)",
    accepts: read,
    subrequests: 1,
    summary:
      "A submitted review, or the caller's own pending one; 404 for another's pending.",
  },
  {
    aspect: "pulls",
    method: "GET",
    path: "/pulls/:number(\\d+)/reviews/:reviewId(\\d+)/comments",
    accepts: read,
    subrequests: 1,
    summary:
      "A page of a submitted review's live line comments, oldest first; the caller's own pending review's drafts, all of them.",
  },
  {
    aspect: "pulls",
    method: "PUT",
    path: "/pulls/:number(\\d+)/reviews/:reviewId(\\d+)",
    accepts: write,
    subrequests: 1,
    summary:
      "Edit a review's body (its author), a pending one's too. A submitted one's prior body is kept.",
  },
  {
    aspect: "pulls",
    method: "PUT",
    path: "/pulls/:number(\\d+)/reviews/:reviewId(\\d+)/dismissals",
    accepts: write,
    subrequests: 1,
    summary:
      "Dismiss an approval or change request, with a message (write). The decision is recomputed; restorable.",
  },
  {
    aspect: "pulls",
    method: "GET",
    path: "/pulls/:number(\\d+)/comments",
    accepts: read,
    subrequests: 1,
    summary: "A page of the pull's review comments, oldest first.",
  },
  {
    aspect: "pulls",
    method: "POST",
    path: "/pulls/:number(\\d+)/comments",
    accepts: write,
    subrequests: 4,
    summary:
      "A line comment at the head, or a reply (`inReplyTo`) in a thread, outside a review. 201; 409 when `commitOid` (the head the diff was read at) isn't the head now. Stored with its diff hunk: can() 1, a fork head's loan ≤1, the engine 1. Teams it mentions are expanded (1).",
  },
  {
    aspect: "pulls",
    method: "GET",
    path: "/pulls/:number(\\d+)/threads",
    accepts: read,
    subrequests: 1,
    summary:
      "A page of the pull's threads, each with its live comments (at most 100), resolution and whether it's outdated; oldest first, or newest first with ?order=desc.",
  },
  {
    aspect: "pulls",
    method: "GET",
    path: "/pulls/:number(\\d+)/threads/:threadId(\\d+)",
    accepts: read,
    subrequests: 1,
    summary:
      "One thread with its live comments (at most 100); 404 when it isn't this pull's or has none left.",
  },
  {
    aspect: "pulls",
    method: "GET",
    path: "/pulls/comments",
    accepts: read,
    subrequests: 1,
    summary:
      "A page of the repository's live review comments, every pull's, oldest first.",
  },
  {
    aspect: "pulls",
    method: "GET",
    path: "/pulls/comments/:commentId(\\d+)",
    accepts: read,
    subrequests: 1,
    summary: "One live review comment, or the caller's own draft.",
  },
  {
    aspect: "pulls",
    method: "PATCH",
    path: "/pulls/comments/:commentId(\\d+)",
    accepts: write,
    subrequests: 1,
    summary:
      "Edit a review comment (its author or triage). The prior body is kept. The caller's own draft too.",
  },
  {
    aspect: "pulls",
    method: "DELETE",
    path: "/pulls/comments/:commentId(\\d+)",
    accepts: write,
    subrequests: 1,
    summary:
      "Delete a review comment (its author or triage): hidden at once, restorable for the window; the caller's own draft is removed. 204.",
  },
  {
    aspect: "pulls",
    method: "GET",
    path: "/pulls/comments/:commentId(\\d+)/reactions",
    accepts: read,
    subrequests: 1,
    summary: "A page of a review comment's reactions.",
  },
  {
    aspect: "pulls",
    method: "POST",
    path: "/pulls/comments/:commentId(\\d+)/reactions",
    accepts: write,
    subrequests: 1,
    summary:
      "React to a review comment: 201 when new, 200 when already there. A locked conversation takes reactions from write up.",
  },
  {
    aspect: "pulls",
    method: "DELETE",
    path: "/pulls/comments/:commentId(\\d+)/reactions/:content",
    accepts: write,
    subrequests: 1,
    summary: "Remove the caller's own reaction to a review comment. 204.",
  },
  {
    aspect: "pulls",
    method: "PUT",
    path: "/pulls/comments/:commentId(\\d+)/resolution",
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
    accepts: [principal, COLLAB],
    subrequests: 1,
    summary:
      "A thing's prior versions, newest first (`thing`: review/40, review-comment/7, thread/7, pending/41, pull/3/base…). A discarded pending review's versions show only to its author.",
  },
  {
    aspect: "pulls",
    method: "POST",
    path: "/pulls/versions/restore",
    accepts: [principal, COLLAB],
    subrequests: 1,
    summary:
      "Restore `{thingId, version}` under the same rules as the change it undoes; a new version, never a rewrite.",
  },
];

export { PULLS_ROUTES };
