// What a reviewer and an author do with a pull request's reviews once they exist (docs/api/pulls.md):
// a pending review's comments, its submission or discard; a submitted one's body and dismissal; a
// line comment's edit, deletion and reactions; a thread resolved; suggestions applied; and
// auto-merge. Opening, listing and reading are in pulls.ts. The Repo object does each on the
// caller's seal and decides who may.

import { reviewCommentShape, reviewShape } from "@githost/github-shapes/pulls";
import { REACTIONS, type Reaction } from "@githost/github-shapes/issues";
import type { DirectoryRepo } from "@githost/directory/read";
import { disableAutoMerge, enableAutoMerge } from "@githost/repo/merge-client";
import type * as Pulls from "@githost/repo/pulls";
import {
  addPendingComment,
  applySuggestions as applyStored,
  deleteLineComment,
  discardPending,
  dismissReview as dismissStored,
  editLineComment,
  editReview as editStored,
  getLineComment,
  getReview,
  getThread as getStoredThread,
  listLineReactions,
  listThreads as listStoredThreads,
  pendingReview,
  reactOnLine,
  resolveThread,
  submitPending,
  unreactOnLine,
} from "@githost/repo/pulls-client";
import { HttpError } from "@githost/lib/http-error";
import type { Deps } from "./deps.ts";
import { count, invalid, oneOf, onlyFields, text, type Body } from "./body.ts";
import { reactionContent, reactionShape } from "./issues.ts";
import { namesOf, notFound, reachAsked, repoAndMentions } from "./names.ts";
import {
  cursorOf,
  keyOf,
  limitOf,
  spanOf,
  type Page,
  type PageQuery,
} from "./page.ts";
import {
  pullNow,
  lineCommentOf,
  replyOf,
  repoNamed,
  saidIds,
  shapingOf,
  threadsOf,
} from "./pulls.ts";

/** Each function's subrequests at most: directory queries and Domain calls together. */
export const BOUNDS = {
  submitReview: 5,
  discardReview: 4,
  editReview: 3,
  dismissReview: 3,
  addReviewComment: 5,
  editReviewComment: 3,
  deleteReviewComment: 2,
  listCommentReactions: 3,
  createCommentReaction: 3,
  deleteCommentReaction: 2,
  listThreads: 3,
  setResolution: 5,
  applySuggestions: 2,
  // The repository, the change, then the pull as pullNow reads it.
  setAutoMerge: 7,
  clearAutoMerge: 2,
} as const;

/** A review shaped on its author's name: 1 call. */
async function reviewOf(deps: Deps, d: DirectoryRepo, v: Pulls.ReviewVal) {
  const names = await namesOf(deps, [], saidIds(v));
  return reviewShape(shapingOf(deps, d, names), v);
}

/** A line comment shaped on its author's name: 1 call. */
async function commentOf(
  deps: Deps,
  d: DirectoryRepo,
  m: Pulls.ReviewCommentVal,
) {
  const names = await namesOf(deps, [], saidIds(m));
  return reviewCommentShape(shapingOf(deps, d, names), m);
}

const submitted = (): HttpError =>
  invalid("this review has been submitted: only a pending one can change so");

/**
 * The caller's own pending review, with its drafts, by the id the path names: 404 for one that
 * isn't there or is someone else's draft, 422 for a submitted one. 1 call, and 1 more to tell those
 * apart.
 */
async function ownPending(
  deps: Deps,
  d: DirectoryRepo,
  number: number,
  reviewId: number,
): Promise<Pulls.PendingReviewVal> {
  try {
    const p = await pendingReview(deps.collab, d.id, number);
    if (p.review.reviewId === reviewId) return p;
  } catch (e) {
    if (!(e instanceof HttpError && e.status === 404)) throw e;
  }
  await getReview(deps.collab, d.id, number, reviewId);
  throw submitted();
}

/**
 * `POST /repos/:owner/:repo/pulls/:number/reviews/:id/events {event, body?, reach?}`: the caller's pending
 * review sent with its verdict, as GitHub's. Whom its body and its comments mention is resolved here,
 * since nothing was told before; `reach` is ours, one ask for all of it. With the review, the texts it
 * told: its summary and every draft. 5 calls: the repository, the drafts, the names, the write, the author.
 */
export async function submitReview(
  deps: Deps,
  owner: string,
  name: string,
  number: number,
  reviewId: number,
  b: Body,
) {
  onlyFields(b, ["event", "body", "reach"]);
  const event = oneOf(b, "event", [
    "APPROVE",
    "REQUEST_CHANGES",
    "COMMENT",
  ] as const);
  if (event === undefined)
    throw invalid("event is required: APPROVE, REQUEST_CHANGES or COMMENT");
  const body = text(b, "body");
  const reach = reachAsked(b["reach"]);
  const d = await repoNamed(deps, owner, name);
  const draft = await ownPending(deps, d, number, reviewId);
  const said = [
    body ?? draft.review.body,
    ...draft.comments.map((c) => c.body),
  ];
  const { mentionsIn } = await repoAndMentions(deps, owner, name, said);
  const told = said.map((t) => mentionsIn(t, reach));
  const mentions = [...new Set(told.flatMap((m) => m.mentions ?? []))];
  const mentionedTeams = [
    ...new Set(told.flatMap((m) => m.mentionedTeams ?? [])),
  ];
  const asked = Object.fromEntries(
    told.flatMap((m) => Object.entries(m.reach ?? {})),
  );
  const v = await submitPending(deps.collab, d.id, number, {
    event,
    ...(body === undefined ? {} : { body }),
    ...(mentions.length === 0 ? {} : { mentions }),
    ...(mentionedTeams.length === 0 ? {} : { mentionedTeams }),
    ...(Object.keys(asked).length === 0 ? {} : { reach: asked }),
  });
  return { review: await reviewOf(deps, d, v), said };
}

/**
 * `DELETE /repos/:owner/:repo/pulls/:number/reviews/:id`: the caller's pending review discarded,
 * answered as it was. 422 for a submitted one. 4 calls.
 */
export async function discardReview(
  deps: Deps,
  owner: string,
  name: string,
  number: number,
  reviewId: number,
) {
  const d = await repoNamed(deps, owner, name);
  // A pending review by id is its author's alone, so this one is the caller's.
  const v = await getReview(deps.collab, d.id, number, reviewId);
  if (v.state !== "PENDING") throw submitted();
  await discardPending(deps.collab, d.id, number);
  return await reviewOf(deps, d, v);
}

/** `PUT /repos/:owner/:repo/pulls/:number/reviews/:id {body}`: its summary, by its author. 3 calls. */
export async function editReview(
  deps: Deps,
  owner: string,
  name: string,
  number: number,
  reviewId: number,
  b: Body,
) {
  onlyFields(b, ["body"]);
  const body = text(b, "body");
  if (body === undefined) throw invalid("body is required");
  const d = await repoNamed(deps, owner, name);
  const v = await editStored(deps.collab, d.id, number, reviewId, body);
  return await reviewOf(deps, d, v);
}

/**
 * `PUT /repos/:owner/:repo/pulls/:number/reviews/:id/dismissals {message, event?}`: GitHub's
 * dismissal, whose `event` is only ever DISMISS. 3 calls.
 */
export async function dismissReview(
  deps: Deps,
  owner: string,
  name: string,
  number: number,
  reviewId: number,
  b: Body,
) {
  onlyFields(b, ["message", "event"]);
  oneOf(b, "event", ["DISMISS"] as const);
  const message = text(b, "message");
  if (message === undefined || message.trim() === "")
    throw invalid("message is required");
  const d = await repoNamed(deps, owner, name);
  const v = await dismissStored(deps.collab, d.id, number, reviewId, message);
  return await reviewOf(deps, d, v);
}

/**
 * `POST /repos/:owner/:repo/pulls/:number/reviews/:id/comments` (ours; GitHub's is GraphQL's):
 * a line comment, or a reply (`in_reply_to`), added to the caller's pending review. 5 calls.
 */
export async function addReviewComment(
  deps: Deps,
  owner: string,
  name: string,
  number: number,
  reviewId: number,
  b: Body,
) {
  onlyFields(b, [
    "body",
    "path",
    "line",
    "side",
    "start_line",
    "start_side",
    "in_reply_to",
  ]);
  const reply = count(b, "in_reply_to");
  const comment =
    reply === undefined ? lineCommentOf(b, "comment") : replyOf(b, reply);
  const d = await repoNamed(deps, owner, name);
  const v = await getReview(deps.collab, d.id, number, reviewId);
  if (v.state !== "PENDING") throw submitted();
  const now = await addPendingComment(deps.collab, d.id, number, comment);
  // The drafts as they stood with this one added: ids only grow, so it's the highest.
  const added = Math.max(...now.comments.map((c) => c.commentId));
  return await commentOf(
    deps,
    d,
    await getLineComment(deps.collab, d.id, added),
  );
}

/** `PATCH /repos/:owner/:repo/pulls/comments/:id {body}`: its author, or triage. 3 calls. */
export async function editReviewComment(
  deps: Deps,
  owner: string,
  name: string,
  commentId: number,
  b: Body,
) {
  onlyFields(b, ["body"]);
  const body = text(b, "body");
  if (body === undefined) throw invalid("body is required");
  const d = await repoNamed(deps, owner, name);
  const m = await editLineComment(deps.collab, d.id, commentId, body);
  return await commentOf(deps, d, m);
}

/** `DELETE /repos/:owner/:repo/pulls/comments/:id`: its author, or triage. 2 calls. */
export async function deleteReviewComment(
  deps: Deps,
  owner: string,
  name: string,
  commentId: number,
): Promise<void> {
  const d = await repoNamed(deps, owner, name);
  await deleteLineComment(deps.collab, d.id, commentId);
}

/**
 * `GET /repos/:owner/:repo/pulls/comments/:id/reactions?content=`: a page, oldest first, as
 * an issue comment's. 3 calls.
 */
export async function listCommentReactions(
  deps: Deps,
  owner: string,
  name: string,
  commentId: number,
  content: string | undefined,
  q: PageQuery,
): Promise<Page<ReturnType<typeof reactionShape>>> {
  const { limit, skip } = spanOf(q);
  const only = oneOf<Reaction>({ content }, "content", REACTIONS);
  const d = await repoNamed(deps, owner, name);
  const page = await listLineReactions(deps.collab, d.id, commentId, {
    cursor: keyOf(q, "reactions"),
    limit,
    skip,
    content: only,
  });
  const items = page.items;
  const names = await namesOf(
    deps,
    [],
    items.map((r) => r.account),
  );
  const s = shapingOf(deps, d, names);
  return {
    items: items.map((r) => reactionShape(s, r)),
    next: page.next === null ? null : cursorOf("reactions", page.next),
  };
}

/** `POST /repos/:owner/:repo/pulls/comments/:id/reactions {content}`. 3 calls. */
export async function createCommentReaction(
  deps: Deps,
  owner: string,
  name: string,
  commentId: number,
  b: Body,
) {
  const content = oneOf<Reaction>(b, "content", REACTIONS);
  if (content === undefined) throw invalid("content is required");
  const d = await repoNamed(deps, owner, name);
  const r = await reactOnLine(deps.collab, d.id, commentId, content);
  const names = await namesOf(deps, [], [r.account]);
  return reactionShape(shapingOf(deps, d, names), r);
}

/** `DELETE /repos/:owner/:repo/pulls/comments/:id/reactions/:reaction_id`: the caller's. 2 calls. */
export async function deleteCommentReaction(
  deps: Deps,
  owner: string,
  name: string,
  commentId: number,
  reactionId: number,
): Promise<void> {
  const content = reactionContent(reactionId);
  if (content === undefined) throw notFound();
  const d = await repoNamed(deps, owner, name);
  await unreactOnLine(deps.collab, d.id, commentId, content);
}

/** `GET /repos/:owner/:repo/pulls/:number/threads` (ours): a page, oldest first. 3 calls. */
export async function listThreads(
  deps: Deps,
  owner: string,
  name: string,
  number: number,
  q: PageQuery,
): Promise<Page<Awaited<ReturnType<typeof threadsOf>>[number]>> {
  const limit = limitOf(q);
  const cursor = keyOf(q, "pulls");
  const d = await repoNamed(deps, owner, name);
  const page = await listStoredThreads(deps.collab, d.id, number, {
    cursor,
    limit,
  });
  return {
    items: await threadsOf(deps, d, page.items),
    next: page.next === null ? null : cursorOf("pulls", page.next),
  };
}

/**
 * `PUT` (resolve) and `DELETE` (unresolve) `/repos/:owner/:repo/pulls/:number/threads/:id/resolution`
 * (ours; GitHub's is GraphQL's): the thread as it is after. It's read first, so a thread of another
 * pull request is a 404 here. 5 calls.
 */
export async function setResolution(
  deps: Deps,
  owner: string,
  name: string,
  number: number,
  threadId: number,
  resolved: boolean,
) {
  const d = await repoNamed(deps, owner, name);
  await getStoredThread(deps.collab, d.id, number, threadId);
  await resolveThread(deps.collab, d.id, threadId, resolved);
  const after = await getStoredThread(deps.collab, d.id, number, threadId);
  const [thread] = await threadsOf(deps, d, [after]);
  if (thread === undefined) throw notFound();
  return thread;
}

/**
 * `POST /repos/:owner/:repo/pulls/:number/suggestions {comments, commit_message?}` (ours; GitHub
 * applies them only in its UI): those comments' suggestions as one commit on the head. 2 calls.
 */
export async function applySuggestions(
  deps: Deps,
  owner: string,
  name: string,
  number: number,
  b: Body,
) {
  onlyFields(b, ["comments", "commit_message"]);
  const ids: unknown = b["comments"];
  if (
    !Array.isArray(ids) ||
    ids.length === 0 ||
    !ids.every(
      (id): id is number =>
        typeof id === "number" && Number.isSafeInteger(id) && id > 0,
    )
  )
    throw invalid("comments must be a list of review comment ids");
  const message = text(b, "commit_message");
  const d = await repoNamed(deps, owner, name);
  return await applyStored(deps.collab, d.id, number, ids, message);
}

/**
 * `PUT /repos/:owner/:repo/pulls/:number/auto-merge {merge_method?, commit_title?, commit_message?}`
 * (ours; GitHub's is GraphQL's): the pull request, its `auto_merge` as it is now (null when it could
 * merge at once, and did). 7 calls: the repository, the change, and pullNow's.
 */
export async function setAutoMerge(
  deps: Deps,
  owner: string,
  name: string,
  number: number,
  b: Body,
) {
  onlyFields(b, ["merge_method", "commit_title", "commit_message"]);
  const method =
    oneOf(b, "merge_method", ["merge", "squash", "rebase"] as const) ?? "merge";
  const d = await repoNamed(deps, owner, name);
  await enableAutoMerge(deps.collab, d.id, number, {
    method,
    commitTitle: text(b, "commit_title"),
    commitMessage: text(b, "commit_message"),
  });
  return await pullNow(deps, d, number);
}

/** `DELETE /repos/:owner/:repo/pulls/:number/auto-merge`. 2 calls. */
export async function clearAutoMerge(
  deps: Deps,
  owner: string,
  name: string,
  number: number,
): Promise<void> {
  const d = await repoNamed(deps, owner, name);
  await disableAutoMerge(deps.collab, d.id, number);
}
