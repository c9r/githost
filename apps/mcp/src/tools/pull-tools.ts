// The pull request tools (program design/mcp.md, "Pulls"): pull_request, open_pull_request,
// update_pull_request and review_pull_request, onto the repository object's pulls routes
// (repo/pulls-client.ts) with S(mcp, collab) on the caller's seal. A pull's conversation is its
// issue part: `issue` reads it and `comment` adds to it, with the pull's number.
//
// pull_request carries what reviewers wrote: an agent sent back with a reason has it where it hears
// of it, newest first, and never has to ask for it to be said again.
//
// review_pull_request carries its line comments, so a reviewer points at the lines. Answering and
// settling one is issue-tools.ts' `comment`. Merging is merge-tools.ts'.
//
// open_pull_request names its branches: POST /pulls reads this repository's tips itself, in its
// transaction, so a head can't move between reading it and opening (collab-port/4). A fork's head
// (`owner:branch`) is read here, from the fork's own object, and a base change on
// update_pull_request likewise, since PATCH takes the base's commit.
import { namedByIds, repoAndLogins, type Named } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as InboxClient from "@githost/repo/inbox";
import * as Pulls from "@githost/repo/pulls";
import * as PullsClient from "@githost/repo/pulls-client";
import * as RefsClient from "@githost/repo/refs-client";
import { leftOutNotice, loginsIn } from "@githost/rest/bodies";
import { mentionsAmong } from "@githost/rest/names";
import {
  COLLAB_PURPOSE,
  INBOX_PURPOSE,
  S,
  WRITE_ONCE,
  collab,
  isResult,
  iso,
  loginOf,
  mentionLogins,
  pageOf,
  positive,
  repoName,
  resolve,
  type Resolved,
  idsOf,
  strings,
  viaField,
} from "./collab-kit.ts";
import {
  READ,
  badArguments,
  object,
  str,
  toolResult,
  type Tool,
  type ToolArgs,
  type ToolContext,
  type ToolResult,
} from "./tool.ts";

const VERDICTS = ["APPROVE", "REQUEST_CHANGES", "COMMENT"] as const;

/** A git branch name as a tool takes it: no spaces, no `..`, no leading `refs/` or `-`. */
const BRANCH = /^(?!refs\/)(?!-)(?!.*\.\.)[^\s~^:?*[\\]+$/;

/** The most reviewers one call requests, or withdraws (GitHub's requested_reviewers takes 15). */
const MAX_REVIEWERS = 10;

/** A commit id: 40 hex digits (SHA-1) or 64 (SHA-256). */
const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** The ids a pull names, for one directory batch. */
function pullIds(p: Pulls.Stored): number[] {
  return [
    p.issue.author.accountId,
    ...p.issue.assignees,
    ...p.requestedReviewers,
    ...p.waitingOn.accounts,
    ...(p.merged === null ? [] : [p.merged.by.accountId]),
  ];
}

function pullView(
  p: Pulls.Stored,
  named: Named,
  url: string,
): Record<string, unknown> {
  return {
    number: p.number,
    title: p.issue.title,
    body: p.issue.body,
    state: p.issue.state,
    draft: p.draft,
    author: loginOf(named, p.issue.author.accountId),
    ...viaField(p.issue.author),
    head: { ref: p.head.ref, sha: p.head.oid, repo_id: p.head.repoId },
    // A fork's head this repository has no copy of, and why: the pull request needs its fork.
    ...(p.headCopy === null || p.headCopy.missing === null
      ? {}
      : { head_not_copied: Pulls.HEAD_MISSING[p.headCopy.missing] }),
    base: { ref: p.base.ref, sha: p.base.oid },
    merged:
      p.merged === null
        ? null
        : {
            at: iso(p.merged.at),
            by: loginOf(named, p.merged.by.accountId),
            sha: p.merged.oid,
            method: p.merged.method,
          },
    mergeable: p.mergeable,
    review_state: p.reviewState,
    waiting_on: {
      kind: p.waitingOn.kind,
      logins: p.waitingOn.accounts.map((id) => loginOf(named, id)),
    },
    requested_reviewers: p.requestedReviewers.map((id) => loginOf(named, id)),
    assignees: p.issue.assignees.map((id) => loginOf(named, id)),
    labels: p.issue.labels.map((l) => l.name),
    commits: p.commits,
    additions: p.additions,
    deletions: p.deletions,
    changed_files: p.changedFiles,
    comments: p.issue.comments,
    review_comments: p.reviewComments,
    created_at: iso(p.issue.createdAt),
    updated_at: iso(p.issue.updatedAt),
    url,
  };
}

/** A list's cursor argument: undefined when absent, null when it isn't one the Repo gave. */
function cursorArg(a: ToolArgs, k: string): string | undefined | null {
  const v = str(a, k);
  return v === undefined || /^[1-9]\d{0,15}$/.test(v) ? v : null;
}

/** Reviews, and threads of line comments, one answer carries; and the comments of one thread. */
const MAX_REVIEWS = 20;
const MAX_THREADS = 20;
const MAX_THREAD_COMMENTS = 10;

/** The Repo's most line comments in a review (pulls.ts MAX_REVIEW_COMMENTS). */
const MAX_LINE_COMMENTS = 100;

/** A line comment as an agent writes it: GitHub's names. */
interface LineAsked {
  readonly path: string;
  readonly line: number;
  readonly startLine: number | undefined;
  readonly side: "LEFT" | "RIGHT";
  readonly body: string;
}

/** review_pull_request's `comments`; the message naming the first that's wrong. */
function linesAsked(v: unknown): readonly LineAsked[] | string {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.length > MAX_LINE_COMMENTS)
    return `comments must be a list of at most ${String(MAX_LINE_COMMENTS)}`;
  const list: readonly unknown[] = v;
  const asked: LineAsked[] = [];
  for (const [i, given] of list.entries()) {
    const at = `comments[${String(i)}]`;
    if (typeof given !== "object" || given === null || Array.isArray(given))
      return at + " must be an object: {path, line, body}";
    const c: ToolArgs = { ...given };
    const path = str(c, "path");
    const body = str(c, "body");
    if (path === undefined || body === undefined)
      return at + " needs a path, a line and a body";
    const line = positive(c, "line");
    if (typeof line === "string") return `${at}: ${line}`;
    const startLine =
      c["start_line"] == null ? undefined : positive(c, "start_line");
    if (typeof startLine === "string") return `${at}: ${startLine}`;
    const side = c["side"] ?? "RIGHT";
    if (side !== "LEFT" && side !== "RIGHT")
      return at + ": side must be LEFT or RIGHT";
    asked.push({ path, line, startLine, side, body });
  }
  return asked;
}

/** A review as its author gave it: the verdict, the words, and whether the head moved since. */
function reviewView(
  v: Pulls.ReviewVal,
  head: string,
  named: Named,
): Record<string, unknown> {
  return {
    id: v.reviewId,
    author: loginOf(named, v.author.accountId),
    ...viaField(v.author),
    state: v.state,
    body: v.body,
    commit_id: v.commitOid,
    on_current_head: v.commitOid === head,
    submitted_at: iso(v.submittedAt),
  };
}

/** The comments of a thread an answer shows: the first, which says what it's about, and the latest. */
function shownOf(t: Pulls.ReviewThreadVal): readonly Pulls.ReviewCommentVal[] {
  return t.comments.length <= MAX_THREAD_COMMENTS
    ? t.comments
    : [...t.comments.slice(0, 1), ...t.comments.slice(1 - MAX_THREAD_COMMENTS)];
}

/** Line comments on one place in the diff, and whether they're settled. */
function threadView(
  t: Pulls.ReviewThreadVal,
  named: Named,
): Record<string, unknown> {
  const shown = shownOf(t);
  const [root] = t.comments;
  const left = t.replies + 1 - shown.length;
  return {
    id: t.threadId,
    path: t.path,
    // The line it's on now; gone from the diff, the line it was written on.
    line: root?.line ?? root?.originalLine ?? null,
    ...(root?.startLine == null ? {} : { start_line: root.startLine }),
    side: root?.side ?? null,
    outdated: t.outdated,
    resolved: t.resolved !== null,
    ...(t.resolved === null
      ? {}
      : { resolved_by: loginOf(named, t.resolved.by.accountId) }),
    comments: shown.map((c) => ({
      id: c.commentId,
      review: c.reviewId,
      author: loginOf(named, c.author.accountId),
      ...viaField(c.author),
      body: c.body,
      created_at: iso(c.createdAt),
    })),
    ...(left > 0 ? { comments_omitted: left } : {}),
  };
}

/** The accounts a page of reviews and threads names. */
function reviewIds(
  reviews: readonly Pulls.ReviewVal[],
  threads: readonly Pulls.ReviewThreadVal[],
): number[] {
  return [
    ...reviews.map((v) => v.author.accountId),
    ...threads.flatMap((t) => [
      ...(t.resolved === null ? [] : [t.resolved.by.accountId]),
      ...shownOf(t).map((c) => c.author.accountId),
    ]),
  ];
}

/** A branch argument; the message when it's missing or isn't a branch name. */
function branchArg(a: ToolArgs, k: string): string | { readonly bad: string } {
  const v = str(a, k);
  if (v === undefined) return { bad: k + " is required" };
  return BRANCH.test(v) ? v : { bad: k + " must be a branch name" };
}

/**
 * The head as the Repo takes it: this repository's branch by name (the Repo reads its tip), or a
 * fork's `owner:branch` with its tip read from the fork's object. Two subrequests for a fork (the
 * directory, the fork's refs), none for a branch here. A tool error's message when it can't be.
 */
async function headOf(
  ctx: ToolContext,
  base: Resolved,
  head: string,
): Promise<Pulls.BranchAsked | string> {
  const colon = head.indexOf(":");
  if (colon < 0)
    return BRANCH.test(head)
      ? { ref: head, repoId: base.repo.id }
      : "head must be a branch name, or owner:branch for a fork";
  const owner = head.slice(0, colon);
  const ref = head.slice(colon + 1);
  if (owner === "" || owner.includes("/") || !BRANCH.test(ref))
    return "head must be a branch name, or owner:branch for a fork";
  // No such fork, one the caller can't read and one without the branch are answered alike.
  const none =
    "no branch " + ref + " in " + owner + "/" + base.repo.name + " you can see";
  const { repo: fork } = await repoAndLogins(
    ctx.directory,
    owner,
    base.repo.name,
    [],
  );
  if (fork === undefined) return none;
  try {
    const oid = await ctx.call("repo", (token) =>
      RefsClient.branchTip(collab(ctx, token), fork.id, ref),
    );
    return oid === undefined ? none : { ref, oid, repoId: fork.id };
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) return none;
    throw error;
  }
}

const pullRequest: Tool = {
  name: "pull_request",
  title: "A pull request",
  description:
    "A pull request: title, body, state, head and base, mergeability and whose move it is, requested reviewers, the size of its diff, and what reviewers wrote: `reviews` (who, the verdict, their words) and `line_comments` (the file and line, what was said there, and whether it's resolved), both newest first, 20 of each. A `next` beside either means there are more: pass it back as `reviews_cursor` or `line_comments_cursor`, and the answer has that list's next page. Its conversation is `issue` with the same number. Reading it marks its notification read, if you have one.",
  inputSchema: object(
    {
      repo: S.repo,
      number: S.number,
      reviews_cursor: {
        type: "string",
        description: "The previous answer's `reviews.next`.",
      },
      line_comments_cursor: {
        type: "string",
        description: "The previous answer's `line_comments.next`.",
      },
    },
    ["repo", "number"],
  ),
  annotations: { title: "A pull request", ...READ },
  purpose: COLLAB_PURPOSE,
  otherPurposes: [INBOX_PURPOSE],
  // The directory batch, the pull, its reviews, its line comments, the names, the Inbox's mark.
  bound: 6,
  write: false,
  async handler(a, ctx) {
    const r = repoName(a);
    if (typeof r === "string") return badArguments(r);
    const number = positive(a, "number");
    if (typeof number === "string") return badArguments(number);
    const reviewsFrom = cursorArg(a, "reviews_cursor");
    const linesFrom = cursorArg(a, "line_comments_cursor");
    if (reviewsFrom === null || linesFrom === null)
      return badArguments(
        "a cursor is the `next` of the list it pages, from a previous answer",
      );
    const names = await resolve(ctx, r.owner, r.name, []);
    if (isResult(names)) return names;
    const repoId = names.repo.id;
    // A page of one list reads that list alone.
    const first = reviewsFrom === undefined && linesFrom === undefined;
    const [pull, reviews, threads] = await Promise.all([
      ctx.call("repo", (token) =>
        PullsClient.get(collab(ctx, token), repoId, number),
      ),
      first || reviewsFrom !== undefined
        ? ctx.call("repo", (token) =>
            PullsClient.listReviews(collab(ctx, token), repoId, number, {
              cursor: reviewsFrom,
              limit: MAX_REVIEWS,
              order: "desc",
            }),
          )
        : undefined,
      first || linesFrom !== undefined
        ? ctx.call("repo", (token) =>
            PullsClient.listThreads(collab(ctx, token), repoId, number, {
              cursor: linesFrom,
              limit: MAX_THREADS,
              order: "desc",
            }),
          )
        : undefined,
    ]);
    const named = await namedByIds(ctx.directory, [
      ...pullIds(pull),
      ...reviewIds(reviews?.items ?? [], threads?.items ?? []),
    ]);
    await ctx.call(
      "repo",
      (token) =>
        InboxClient.markSubjectsRead(
          { InboxDomain: ctx.bindings.InboxDomain, token },
          { accountId: ctx.principal.id },
          {
            subjects: [{ repoId, type: "PullRequest", number, path: null }],
          },
        ),
      INBOX_PURPOSE,
    );
    return toolResult(false, {
      ...pullView(pull, named, pageOf(ctx, names, number, true)),
      ...(reviews === undefined
        ? {}
        : {
            reviews: {
              items: reviews.items.map((v) =>
                reviewView(v, pull.head.oid, named),
              ),
              next: reviews.next,
            },
          }),
      ...(threads === undefined
        ? {}
        : {
            line_comments: {
              items: threads.items.map((t) => threadView(t, named)),
              next: threads.next,
            },
          }),
    });
  },
};

const openPullRequest: Tool = {
  name: "open_pull_request",
  title: "Open a pull request",
  description:
    "Opens a pull request as you, from a branch of this repository (`head`: push it first) into `base`. `head` may be `owner:branch` for a branch of your fork. `draft` opens it as a draft, which can't merge until marked ready (update_pull_request). Refused if one is already open for the same branches, or a branch doesn't exist. @mentions in the body notify who they name.",
  inputSchema: object(
    {
      repo: S.repo,
      head: {
        type: "string",
        description:
          "The branch with the changes (or `owner:branch` in a fork).",
      },
      base: {
        type: "string",
        description: "The branch to merge into, usually the default branch.",
      },
      title: { type: "string" },
      body: { type: "string", description: "The description, in Markdown." },
      draft: { type: "boolean" },
    },
    ["repo", "head", "base", "title"],
  ),
  annotations: { title: "Open a pull request", ...WRITE_ONCE },
  purpose: COLLAB_PURPOSE,
  // The directory batch, the write; a fork's head adds its directory read and its tip.
  bound: 4,
  write: true,
  tells: true,
  async handler(a, ctx) {
    const r = repoName(a);
    if (typeof r === "string") return badArguments(r);
    const title = str(a, "title");
    if (title === undefined) return badArguments("title is required");
    const base = branchArg(a, "base");
    if (typeof base !== "string") return badArguments(base.bad);
    const headArg = str(a, "head");
    if (headArg === undefined) return badArguments("head is required");
    if (a.draft !== undefined && typeof a.draft !== "boolean")
      return badArguments("draft must be true or false");
    const body = str(a, "body");
    const full = r.owner + "/" + r.name;
    const names = await resolve(
      ctx,
      r.owner,
      r.name,
      mentionLogins(body, full),
    );
    if (isResult(names)) return names;
    const head = await headOf(ctx, names, headArg);
    if (typeof head === "string") return badArguments(head);
    const repoId = names.repo.id;
    const opened = await ctx.call("repo", (token) =>
      PullsClient.open(collab(ctx, token), repoId, {
        title,
        body,
        head,
        base: { ref: base, repoId },
        draft: a.draft === true ? true : undefined,
        ...mentionsAmong(names, body, full),
      }),
    );
    return toolResult(
      false,
      {
        number: opened.number,
        head: { ref: opened.head.ref, sha: opened.head.oid },
        base: { ref: opened.base.ref, sha: opened.base.oid },
        draft: opened.draft,
        url: pageOf(ctx, names, opened.number, true),
      },
      "opened #" + String(opened.number),
    );
  },
};

const updatePullRequest: Tool = {
  name: "update_pull_request",
  title: "Update a pull request",
  description:
    "Changes a pull request's title, body, base branch or draft state, or closes or reopens it: only what you give. `draft: false` marks a draft ready for review; `draft: true` converts it back to a draft. `reviewers` asks people or agents to review it and `remove_reviewers` withdraws a request (GitHub's requested reviewers): to hand a review you were asked for to someone else, give them in `reviewers` and yourself in `remove_reviewers`. Each one asked is told. Its author, or someone with triage access.",
  inputSchema: object(
    {
      repo: S.repo,
      number: S.number,
      title: { type: "string" },
      body: {
        type: "string",
        description: "The new description, in Markdown.",
      },
      base: { type: "string", description: "A new branch to merge into." },
      draft: { type: "boolean" },
      state: { type: "string", enum: ["open", "closed"] },
      reviewers: S.logins("Whom to ask for a review"),
      remove_reviewers: S.logins("Whose review request to withdraw"),
    },
    ["repo", "number"],
  ),
  annotations: {
    title: "Update a pull request",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  purpose: COLLAB_PURPOSE,
  // The directory batch, the edit; a new base adds its tip, reviewers asked and withdrawn a write
  // each, and naming who's requested now a directory read.
  bound: 6,
  write: true,
  tells: true,
  async handler(a, ctx) {
    const r = repoName(a);
    if (typeof r === "string") return badArguments(r);
    const number = positive(a, "number");
    if (typeof number === "string") return badArguments(number);
    if (a.draft !== undefined && typeof a.draft !== "boolean")
      return badArguments("draft must be true or false");
    const state = str(a, "state");
    if (state !== undefined && state !== "open" && state !== "closed")
      return badArguments("state must be open or closed");
    const baseArg = a.base === undefined ? undefined : branchArg(a, "base");
    if (baseArg !== undefined && typeof baseArg !== "string")
      return badArguments(baseArg.bad);
    const title = str(a, "title");
    // An empty body clears it, so it's passed as given, "" included.
    const body = typeof a.body === "string" ? a.body : undefined;
    const draft = typeof a.draft === "boolean" ? a.draft : undefined;
    const asked = strings(a, "reviewers", MAX_REVIEWERS);
    if (typeof asked === "string") return badArguments(asked);
    const withdrawn = strings(a, "remove_reviewers", MAX_REVIEWERS);
    if (typeof withdrawn === "string") return badArguments(withdrawn);
    const asking = asked ?? [];
    const withdrawing = withdrawn ?? [];
    const edits = [title, body, baseArg, draft, state];
    const editing = edits.some((x) => x !== undefined);
    if (!editing && asking.length + withdrawing.length === 0)
      return badArguments(
        "give at least one of title, body, base, draft, state, reviewers or remove_reviewers",
      );
    const full = r.owner + "/" + r.name;
    const names = await resolve(ctx, r.owner, r.name, [
      ...mentionLogins(body, full),
      ...asking,
      ...withdrawing,
    ]);
    if (isResult(names)) return names;
    const repoId = names.repo.id;
    const askedIds = idsOf(names, asking);
    if (typeof askedIds === "string") return badArguments(askedIds);
    const withdrawnIds = idsOf(names, withdrawing);
    if (typeof withdrawnIds === "string") return badArguments(withdrawnIds);
    let base: Pulls.Branch | undefined;
    if (baseArg !== undefined) {
      const oid = await ctx.call("repo", (token) =>
        RefsClient.branchTip(collab(ctx, token), repoId, baseArg),
      );
      if (oid === undefined)
        return badArguments("no branch " + baseArg + " in " + full);
      base = { ref: baseArg, oid, repoId };
    }
    let updated: Pulls.Stored | undefined;
    if (editing)
      updated = await ctx.call("repo", (token) =>
        PullsClient.edit(collab(ctx, token), repoId, number, {
          title,
          body,
          state,
          base,
          draft,
          ...mentionsAmong(names, body, full),
        }),
      );
    // Asked first, so a refused reviewer leaves the request with whoever held it, never with nobody.
    if (askedIds.length > 0)
      updated = await ctx.call("repo", (token) =>
        PullsClient.requestReviewers(
          collab(ctx, token),
          repoId,
          number,
          { reviewers: askedIds },
          "add",
        ),
      );
    if (withdrawnIds.length > 0)
      updated = await ctx.call("repo", (token) =>
        PullsClient.requestReviewers(
          collab(ctx, token),
          repoId,
          number,
          { reviewers: withdrawnIds },
          "remove",
        ),
      );
    if (updated === undefined) throw new Error("nothing was changed");
    const reviewers = await namedByIds(
      ctx.directory,
      updated.requestedReviewers,
    );
    return toolResult(
      false,
      {
        number,
        state: updated.issue.state,
        draft: updated.draft,
        base: { ref: updated.base.ref, sha: updated.base.oid },
        requested_reviewers: updated.requestedReviewers.map((id) =>
          loginOf(reviewers, id),
        ),
        url: pageOf(ctx, names, number, true),
      },
      "updated #" + String(number),
    );
  },
};

const reviewPullRequest: Tool = {
  name: "review_pull_request",
  title: "Review a pull request",
  description:
    "Reviews a pull request as you: `event` APPROVE, REQUEST_CHANGES or COMMENT, with a `body`, and `comments` on the lines they're about (REQUEST_CHANGES and COMMENT need one or the other). Without `event`, the review stays pending, yours alone to see: add comments with its `review` id and no event, then submit it with `review` and an `event`; nobody is told until then. Point at the line wherever you can: whoever fixes it sees your words beside the code. Approving and requesting changes need review rights on the base branch, and the author can't approve their own. `commit_id` is the head you reviewed (pull_request's head.sha): a review of an older head is refused.",
  inputSchema: object(
    {
      repo: S.repo,
      number: S.number,
      event: {
        type: "string",
        enum: [...VERDICTS],
        description: "The verdict. Leave it out to keep the review pending.",
      },
      review: {
        type: "integer",
        minimum: 1,
        description:
          "Your pending review's id: with `comments` and no event, adds them to it; with `event` (and a `body`, in place of its own), submits it.",
      },
      body: { type: "string" },
      comments: {
        type: "array",
        maxItems: MAX_LINE_COMMENTS,
        description:
          "What you have to say about particular lines, each starting a thread there. A line the pull request's diff doesn't show is refused, and nothing is submitted.",
        items: object(
          {
            path: { type: "string", description: "The file, from the root." },
            line: {
              type: "integer",
              minimum: 1,
              description:
                "The line in the new file, or the old one with side LEFT. For several lines, the last.",
            },
            start_line: {
              type: "integer",
              minimum: 1,
              description: "The first line, when it's about several.",
            },
            side: {
              type: "string",
              enum: ["LEFT", "RIGHT"],
              description:
                "RIGHT, the default: the new file. LEFT: the old one, for a line the change removed.",
            },
            body: {
              type: "string",
              description:
                "Markdown. A ```suggestion block holds lines to put in place of these, which the author can apply as they are.",
            },
          },
          ["path", "line", "body"],
        ),
      },
      commit_id: {
        type: "string",
        description:
          "The head commit you reviewed (pull_request's head.sha). Default: the current head.",
      },
    },
    ["repo", "number"],
  ),
  annotations: { title: "Review a pull request", ...WRITE_ONCE },
  purpose: COLLAB_PURPOSE,
  // Submitting a pending review: the repository, the draft, the directory batch for its names, the
  // submission. Adding to one: the repository, its comments in one write. Otherwise the
  // directory batch and the review.
  bound: 4,
  write: true,
  async handler(a, ctx) {
    const r = repoName(a);
    if (typeof r === "string") return badArguments(r);
    const number = positive(a, "number");
    if (typeof number === "string") return badArguments(number);
    const event = VERDICTS.find((v) => v === a.event);
    if (a.event !== undefined && event === undefined)
      return badArguments("event must be APPROVE, REQUEST_CHANGES or COMMENT");
    const body = str(a, "body");
    const lines = linesAsked(a["comments"]);
    if (typeof lines === "string") return badArguments(lines);
    const commit = str(a, "commit_id");
    if (commit !== undefined && !OID.test(commit))
      return badArguments("commit_id must be a full commit id");
    const full = r.owner + "/" + r.name;
    if (a.review !== undefined) {
      const reviewId = positive(a, "review");
      if (typeof reviewId === "string") return badArguments(reviewId);
      if (commit !== undefined)
        return badArguments(
          "a pending review stays on the commit it was started on",
        );
      if (event === undefined) {
        if (lines.length === 0 || body !== undefined)
          return badArguments(
            "to add to a pending review, give its comments; its body goes with the event that submits it",
          );
        return await addToPending(ctx, r, number, reviewId, lines);
      }
      if (lines.length > 0)
        return badArguments(
          "a pending review's comments are added before it's submitted: send them with review and no event",
        );
      return await submitPendingReview(ctx, r, number, reviewId, {
        event,
        body,
      });
    }
    if (
      event !== undefined &&
      event !== "APPROVE" &&
      body === undefined &&
      lines.length === 0
    )
      return badArguments(event + " needs a body, or comments on lines");
    if (event === undefined)
      return await keepPending(ctx, r, number, {
        body,
        commit,
        lines,
      });
    const names = await resolve(
      ctx,
      r.owner,
      r.name,
      loginsIn([body, ...lines.map((c) => c.body)], full),
    );
    if (isResult(names)) return names;
    const repoId = names.repo.id;
    const review = await ctx.call("repo", (token) =>
      PullsClient.submitReview(collab(ctx, token), repoId, number, {
        event,
        body,
        commitOid: commit,
        ...mentionsAmong(names, body, full),
        ...(lines.length === 0
          ? {}
          : {
              comments: lines.map((c) => ({
                ...c,
                ...mentionsAmong(names, c.body, full),
              })),
            }),
      }),
    );
    return reviewed(
      ctx,
      names,
      number,
      review,
      lines.length,
      [body, ...lines.map((c) => c.body)],
      full,
    );
  },
};

/** A review's answer, saying whom its texts name and don't tell (bodies.ts leftOutNotice). */
function reviewed(
  ctx: ToolContext,
  names: Resolved,
  number: number,
  review: Pulls.ReviewVal,
  lineComments: number,
  said: readonly (string | undefined)[],
  full: string,
): ToolResult {
  const result = toolResult(
    false,
    {
      id: review.reviewId,
      state: review.state,
      commit_id: review.commitOid,
      submitted_at: iso(review.submittedAt),
      ...(lineComments === 0 ? {} : { line_comments: lineComments }),
      url: pageOf(ctx, names, number, true),
    },
    review.state === "PENDING"
      ? "pending review " +
          String(review.reviewId) +
          ": submit it with review and an event"
      : "reviewed: " + review.state.toLowerCase().replace("_", " "),
  );
  const notice =
    review.state === "PENDING"
      ? undefined
      : leftOutNotice(
          said.flatMap((t) => (t === undefined ? [] : [t])),
          full,
        );
  return notice === undefined
    ? result
    : {
        ...result,
        content: [...result.content, { type: "text", text: notice }],
      };
}

/** A review kept pending, or added to: the caller's draft, which tells nobody until it's submitted. */
async function keepPending(
  ctx: ToolContext,
  r: { readonly owner: string; readonly name: string },
  number: number,
  draft: {
    readonly body: string | undefined;
    readonly commit: string | undefined;
    readonly lines: Exclude<ReturnType<typeof linesAsked>, string>;
  },
): Promise<ToolResult> {
  const names = await resolve(ctx, r.owner, r.name, []);
  if (isResult(names)) return names;
  const review = await ctx.call("repo", (token) =>
    PullsClient.submitReview(collab(ctx, token), names.repo.id, number, {
      body: draft.body,
      commitOid: draft.commit,
      ...(draft.lines.length === 0 ? {} : { comments: draft.lines }),
    }),
  );
  return reviewed(ctx, names, number, review, draft.lines.length, [], "");
}

/** Line comments added to the caller's pending review `reviewId`, in one write: all or none. */
async function addToPending(
  ctx: ToolContext,
  r: { readonly owner: string; readonly name: string },
  number: number,
  reviewId: number,
  lines: Exclude<ReturnType<typeof linesAsked>, string>,
): Promise<ToolResult> {
  const names = await resolve(ctx, r.owner, r.name, []);
  if (isResult(names)) return names;
  // The Repo checks `reviewId` is still the caller's pending review, in the write itself.
  const added = await ctx.call("repo", (token) =>
    PullsClient.addPendingComments(
      collab(ctx, token),
      names.repo.id,
      number,
      reviewId,
      lines,
    ),
  );
  return reviewed(
    ctx,
    names,
    number,
    added.review,
    added.comments.length,
    [],
    "",
  );
}

/** The caller's pending review submitted, telling whom it and its comments name, as REST does. */
async function submitPendingReview(
  ctx: ToolContext,
  r: { readonly owner: string; readonly name: string },
  number: number,
  reviewId: number,
  submit: {
    readonly event: Pulls.ReviewVerdict;
    readonly body: string | undefined;
  },
): Promise<ToolResult> {
  const full = r.owner + "/" + r.name;
  const repo = await resolve(ctx, r.owner, r.name, []);
  if (isResult(repo)) return repo;
  const draft = await ctx.call("repo", (token) =>
    PullsClient.pendingReview(collab(ctx, token), repo.repo.id, number),
  );
  if (draft.review.reviewId !== reviewId)
    return badArguments(
      "review " +
        String(reviewId) +
        " isn't your pending review on #" +
        String(number),
    );
  const said = [
    submit.body ?? draft.review.body,
    ...draft.comments.map((c) => c.body),
  ];
  const names = await resolve(ctx, r.owner, r.name, loginsIn(said, full));
  if (isResult(names)) return names;
  const told = said.map((t) => mentionsAmong(names, t, full));
  const mentions = [...new Set(told.flatMap((m) => m.mentions ?? []))];
  const mentionedTeams = [
    ...new Set(told.flatMap((m) => m.mentionedTeams ?? [])),
  ];
  const review = await ctx.call("repo", (token) =>
    PullsClient.submitPending(collab(ctx, token), names.repo.id, number, {
      event: submit.event,
      ...(submit.body === undefined ? {} : { body: submit.body }),
      ...(mentions.length === 0 ? {} : { mentions }),
      ...(mentionedTeams.length === 0 ? {} : { mentionedTeams }),
    }),
  );
  return reviewed(ctx, names, number, review, 0, said, full);
}

export { openPullRequest, pullRequest, reviewPullRequest, updatePullRequest };
