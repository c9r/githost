// The issues aspect's typed client (backend-client): one function per route in issues-routes.ts,
// each one call to the repository's object `r<repoId>`. The caller passes the seal it acts with
// (a person's or agent's, a job's), or none for an anonymous read. People go both ways as account
// ids: the front resolves logins (assignees, @mentions) before it calls.
import type { DomainResponse, DomainStub } from "@githost/lib/domain-fetch";
import { fetchDomain, formatAuthorization } from "@githost/lib/domain-fetch";
import { fromHttpErrorResponse } from "@githost/lib/http-error";
import type { VersionSummary } from "@githost/lib/versions";
import {
  pageQuery,
  pathSegment as seg,
  queryString as query,
  skipOf,
} from "../client-url.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Issues from "./issues.ts";

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** The binding as far as the clients use it (env.RepoDomain satisfies it), and the caller's seal. */
interface CollabAccess {
  readonly RepoDomain: { getByName(name: string): DomainStub };
  readonly token: string | undefined;
}

/** Who a write mentions, resolved to account ids by the front. */
interface Mentions {
  readonly mentions?: readonly Repo.AccountId[] | undefined;
  /** The teams of the repository's owner it mentions, as slugs: Repo tells their members. */
  readonly mentionedTeams?: readonly string[] | undefined;
}

/** One call to repository `repoId`; a non-2xx answer is thrown as the HttpError it carries. */
async function callRepo(
  access: CollabAccess,
  repoId: number,
  method: Method,
  path: string,
  body?: unknown,
): Promise<DomainResponse> {
  const stub = access.RepoDomain.getByName("r" + String(repoId));
  const response = await fetchDomain(stub, "https://repo.local" + path, {
    method,
    headers: {
      ...formatAuthorization(access.token),
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw await fromHttpErrorResponse(response);
  return response;
}

function issuePath(number: number): string {
  return "/issues/" + seg(number);
}

function commentPath(commentId: number): string {
  return "/issues/comments/" + seg(commentId);
}

// issues

/** `GET /issues`: a page with open and closed counts. */
async function listIssues(
  access: CollabAccess,
  repoId: number,
  q: Issues.Query,
): Promise<Issues.List<Issues.Val>> {
  const path =
    "/issues" +
    query({
      numbers: q.numbers?.join(",") ?? null,
      state: q.state ?? null,
      labels: q.labels === undefined ? null : q.labels.join(","),
      assignee: q.assignee ?? null,
      author: q.author ?? null,
      mentioned: q.mentioned ?? null,
      milestone: q.milestone ?? null,
      type: q.type ?? null,
      since: q.since ?? null,
      sort: q.sort ?? null,
      direction: q.direction ?? null,
      pulls: q.pulls ?? false,
      files: q.files === true ? true : null,
      cursor: q.cursor ?? null,
      limit: q.limit ?? null,
      skip: skipOf(q),
    });
  return (await callRepo(access, repoId, "GET", path)).json<
    Issues.List<Issues.Val>
  >();
}

/** `GET /issues/similar`: open issues with titles like `title`, but number `except`, best match first. */
async function similarIssues(
  access: CollabAccess,
  repoId: number,
  q: { readonly title: string; readonly except?: number | undefined },
): Promise<Issues.Similar> {
  const path =
    "/issues/similar" + query({ title: q.title, except: q.except ?? null });
  return (await callRepo(access, repoId, "GET", path)).json<Issues.Similar>();
}

/** `POST /issues`. */
async function openIssue(
  access: CollabAccess,
  repoId: number,
  create: Issues.Create & Mentions,
): Promise<Issues.Opened> {
  return (
    await callRepo(access, repoId, "POST", "/issues", create)
  ).json<Issues.Opened>();
}

/** `GET /issues/:n`. */
async function getIssue(
  access: CollabAccess,
  repoId: number,
  number: number,
): Promise<Issues.Val> {
  return (
    await callRepo(access, repoId, "GET", issuePath(number))
  ).json<Issues.Val>();
}

/** `GET /issues/:n/page`: the issue page's one read. */
async function readIssuePage(
  access: CollabAccess,
  repoId: number,
  number: number,
  params: Issues.PageParams = {},
): Promise<Issues.PageRead> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      issuePath(number) +
        "/page" +
        query({
          timeline_after: params.timelineAfter ?? null,
          timeline_from: params.timelineFrom ?? null,
        }),
    )
  ).json<Issues.PageRead>();
}

/** `PATCH /issues/:n`. */
async function editIssue(
  access: CollabAccess,
  repoId: number,
  number: number,
  patch: Issues.Patch & Mentions,
): Promise<Issues.Val> {
  return (
    await callRepo(access, repoId, "PATCH", issuePath(number), patch)
  ).json<Issues.Val>();
}

/** `POST /issues/:n/promote`: a checklist item made an issue of its own; `title` defaults to the item. */
async function promoteItem(
  access: CollabAccess,
  repoId: number,
  number: number,
  promotion: Issues.Promotion & Mentions,
): Promise<Issues.Promoted> {
  return (
    await callRepo(
      access,
      repoId,
      "POST",
      issuePath(number) + "/promote",
      promotion,
    )
  ).json<Issues.Promoted>();
}

/** `POST /issues/import {path}`: the issue file made an issue (a repository admin); whether it was new. */
async function importIssue(
  access: CollabAccess,
  repoId: number,
  path: string,
): Promise<{ readonly issue: Issues.Val; readonly status: 200 | 201 | 202 }> {
  const r = await callRepo(access, repoId, "POST", "/issues/import", {
    path,
  });
  const status = r.status === 201 ? 201 : r.status === 202 ? 202 : 200;
  return { issue: await r.json<Issues.Val>(), status };
}

/** `PUT /issues/:n/lock`, or `DELETE` to unlock. */
async function lockIssue(
  access: CollabAccess,
  repoId: number,
  number: number,
  lock: Issues.Lock,
): Promise<void> {
  if (lock.locked)
    await callRepo(access, repoId, "PUT", issuePath(number) + "/lock", {
      reason: lock.reason,
    });
  else await callRepo(access, repoId, "DELETE", issuePath(number) + "/lock");
}

/** `PUT /issues/:n/subscription`: the caller subscribes (`manual`) or unsubscribes itself. */
async function subscribeIssue(
  access: CollabAccess,
  repoId: number,
  number: number,
  subscribed: boolean,
): Promise<Issues.Subscription> {
  return (
    await callRepo(access, repoId, "PUT", issuePath(number) + "/subscription", {
      subscribed,
    })
  ).json<Issues.Subscription>();
}

/** `GET /subscriptions`: a page of the caller's subscriptions here, by number after `after`. */
async function listSubscriptions(
  access: CollabAccess,
  repoId: number,
  after: number,
  limit: number,
): Promise<{
  readonly subscriptions: readonly Issues.Subscription[];
  readonly next: number | null;
}> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/subscriptions?after=" + String(after) + "&limit=" + String(limit),
    )
  ).json();
}

/** `POST /issues/:n/labels` (add) or `PUT` (replace). */
async function labelIssue(
  access: CollabAccess,
  repoId: number,
  number: number,
  labels: readonly string[],
  mode: "add" | "replace",
): Promise<Issues.Val> {
  return (
    await callRepo(
      access,
      repoId,
      mode === "add" ? "POST" : "PUT",
      issuePath(number) + "/labels",
      { labels },
    )
  ).json<Issues.Val>();
}

/** `DELETE /issues/:n/labels/:name`. */
async function unlabelIssue(
  access: CollabAccess,
  repoId: number,
  number: number,
  name: string,
): Promise<Issues.Val> {
  return (
    await callRepo(
      access,
      repoId,
      "DELETE",
      issuePath(number) + "/labels/" + seg(name),
    )
  ).json<Issues.Val>();
}

/** `POST /issues/:n/assignees` (add) or `DELETE` (remove). */
async function assignIssue(
  access: CollabAccess,
  repoId: number,
  number: number,
  assignees: readonly Repo.AccountId[],
  mode: "add" | "remove",
): Promise<Issues.Val> {
  return (
    await callRepo(
      access,
      repoId,
      mode === "add" ? "POST" : "DELETE",
      issuePath(number) + "/assignees",
      { assignees },
    )
  ).json<Issues.Val>();
}

// sub-issues

/** `GET /issues/:n/sub_issues`: its sub-issues in their order, `limit` of them past `skip`. */
async function listSubIssues(
  access: CollabAccess,
  repoId: number,
  number: number,
  page: {
    readonly limit?: number | undefined;
    readonly skip?: number | undefined;
  } = {},
): Promise<Issues.SubIssuePage> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      issuePath(number) + "/sub_issues" + pageQuery(page),
    )
  ).json<Issues.SubIssuePage>();
}

/** `GET /issues/:n/parent`: its parent (404 when it has none). */
async function getParent(
  access: CollabAccess,
  repoId: number,
  number: number,
): Promise<Issues.Val> {
  return (
    await callRepo(access, repoId, "GET", issuePath(number) + "/parent")
  ).json<Issues.Val>();
}

/** `GET /issues/:n/family`: its parent, sub-issues and dependencies, as links show them. */
async function getFamily(
  access: CollabAccess,
  repoId: number,
  number: number,
): Promise<Issues.Family> {
  return (
    await callRepo(access, repoId, "GET", issuePath(number) + "/family")
  ).json<Issues.Family>();
}

/** `POST /issues/:n/sub_issues`: the parent after. */
async function addSubIssue(
  access: CollabAccess,
  repoId: number,
  number: number,
  add: Issues.SubIssueAdd,
): Promise<Issues.Val> {
  return (
    await callRepo(access, repoId, "POST", issuePath(number) + "/sub_issues", {
      sub_issue_id: add.subIssue,
      replace_parent: add.replaceParent,
    })
  ).json<Issues.Val>();
}

/** `DELETE /issues/:n/sub_issue`: the parent after. */
async function removeSubIssue(
  access: CollabAccess,
  repoId: number,
  number: number,
  subIssue: number,
): Promise<Issues.Val> {
  return (
    await callRepo(access, repoId, "DELETE", issuePath(number) + "/sub_issue", {
      sub_issue_id: subIssue,
    })
  ).json<Issues.Val>();
}

/** `PATCH /issues/:n/sub_issues/priority`: the parent after. */
async function moveSubIssue(
  access: CollabAccess,
  repoId: number,
  number: number,
  move: Issues.SubIssueMove,
): Promise<Issues.Val> {
  return (
    await callRepo(
      access,
      repoId,
      "PATCH",
      issuePath(number) + "/sub_issues/priority",
      {
        sub_issue_id: move.subIssue.number,
        ...repoOf("sub_issue_repo", move.subIssue),
        ...(move.after === undefined
          ? {}
          : {
              after_id: move.after.number,
              ...repoOf("after_repo", move.after),
            }),
        ...(move.before === undefined
          ? {}
          : {
              before_id: move.before.number,
              ...repoOf("before_repo", move.before),
            }),
      },
    )
  ).json<Issues.Val>();
}

/** A sub-issue key's repository on the wire, for one in another repository. */
function repoOf(key: string, k: Issues.SubIssueKey): Record<string, number> {
  return k.repoId === null ? {} : { [key]: k.repoId };
}

// sub-issues across repositories (issues-subs.ts): each end in its own repository

/** `PUT /issues/:n/parent-elsewhere`: the sub-issue's end takes `parent`; the levels below it. */
async function takeParentElsewhere(
  access: CollabAccess,
  repoId: number,
  number: number,
  take: Issues.ParentElsewhereTake,
): Promise<{ readonly below: number }> {
  return (
    await callRepo(
      access,
      repoId,
      "PUT",
      issuePath(number) + "/parent-elsewhere",
      {
        repo_id: take.parent.repoId,
        number: take.parent.number,
        replace_parent: take.replaceParent,
      },
    )
  ).json<{ readonly below: number }>();
}

/** `DELETE /issues/:n/parent-elsewhere`: the sub-issue's end drops `parent`, if it names it. */
async function dropParentElsewhere(
  access: CollabAccess,
  repoId: number,
  number: number,
  parent: Issues.Elsewhere,
): Promise<void> {
  await callRepo(
    access,
    repoId,
    "DELETE",
    issuePath(number) + "/parent-elsewhere",
    { repo_id: parent.repoId, number: parent.number },
  );
}

/** `POST /issues/:n/sub-issues-elsewhere`: the parent's end adds `add.sub`; the parent after. */
async function addSubIssueElsewhere(
  access: CollabAccess,
  repoId: number,
  number: number,
  add: Issues.SubIssueElsewhereAdd,
): Promise<Issues.Val> {
  return (
    await callRepo(
      access,
      repoId,
      "POST",
      issuePath(number) + "/sub-issues-elsewhere",
      { repo_id: add.sub.repoId, number: add.sub.number, below: add.below },
    )
  ).json<Issues.Val>();
}

/** `DELETE /issues/:n/sub-issues-elsewhere`: the parent's end drops `sub`; the parent after. */
async function removeSubIssueElsewhere(
  access: CollabAccess,
  repoId: number,
  number: number,
  sub: Issues.Elsewhere,
): Promise<Issues.Val> {
  return (
    await callRepo(
      access,
      repoId,
      "DELETE",
      issuePath(number) + "/sub-issues-elsewhere",
      { repo_id: sub.repoId, number: sub.number },
    )
  ).json<Issues.Val>();
}

/** `GET /issues/:n/sub-issue-of`: the issue, if its end lists `sub` (404 otherwise). */
async function subIssueOf(
  access: CollabAccess,
  repoId: number,
  number: number,
  sub: Issues.Elsewhere,
): Promise<Issues.Val> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      issuePath(number) +
        "/sub-issue-of" +
        query({ repo_id: sub.repoId, number: sub.number }),
    )
  ).json<Issues.Val>();
}

// dependencies

/** `GET /issues/:n/dependencies/blocked_by` or `/blocking`: those issues, `limit` of them past `skip`. */
async function listDependencies(
  access: CollabAccess,
  repoId: number,
  number: number,
  side: "blocked_by" | "blocking",
  page: {
    readonly limit?: number | undefined;
    readonly skip?: number | undefined;
  } = {},
): Promise<Issues.DependencyPage> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      issuePath(number) + "/dependencies/" + side + pageQuery(page),
    )
  ).json<Issues.DependencyPage>();
}

/** `PUT /issues/:n/dependencies-elsewhere`: this issue's end of a dependency elsewhere. The issue after. */
async function addDependencyElsewhere(
  access: CollabAccess,
  repoId: number,
  number: number,
  add: Issues.DependencyElsewhereAdd,
): Promise<Issues.Val> {
  return (
    await callRepo(
      access,
      repoId,
      "PUT",
      issuePath(number) + "/dependencies-elsewhere",
      {
        side: add.side,
        repo_id: add.other.repoId,
        number: add.other.number,
        open: add.open,
        other_owner: add.otherOwner,
        told: add.told,
      },
    )
  ).json<Issues.Val>();
}

/**
 * `blocker` blocks `blocked`, in another repository: the blocker's end first (1), which refuses what
 * the link mustn't be, then the blocked end (1), told the blocker's state; the first undone if the
 * second refuses (1). The blocked issue after. `otherOwner`: their repositories have other owners.
 */
async function addBlockedByElsewhere(
  access: CollabAccess,
  blocked: Issues.Elsewhere,
  blocker: Issues.Elsewhere,
  otherOwner: boolean,
): Promise<Issues.Val> {
  const by = await addDependencyElsewhere(
    access,
    blocker.repoId,
    blocker.number,
    { side: "blocking", other: blocked, open: true, otherOwner },
  );
  try {
    return await addDependencyElsewhere(
      access,
      blocked.repoId,
      blocked.number,
      {
        side: "blocked_by",
        other: blocker,
        open: by.state === "open",
        otherOwner,
        told: true,
      },
    );
  } catch (error) {
    await dropDependencyElsewhere(
      access,
      blocker.repoId,
      blocker.number,
      "blocking",
      blocked,
    ).catch(() => undefined);
    throw error;
  }
}

/** `DELETE /issues/:n/dependencies-elsewhere`: this issue's end dropped, the other told. The issue after. */
async function dropDependencyElsewhere(
  access: CollabAccess,
  repoId: number,
  number: number,
  side: Issues.DependencySide,
  other: Issues.Elsewhere,
): Promise<Issues.Val> {
  return (
    await callRepo(
      access,
      repoId,
      "DELETE",
      issuePath(number) + "/dependencies-elsewhere",
      { side, repo_id: other.repoId, number: other.number },
    )
  ).json<Issues.Val>();
}

/** `POST /issues/:n/dependencies/blocked_by`: `by` blocks it. The blocked issue after. */
async function addBlockedBy(
  access: CollabAccess,
  repoId: number,
  number: number,
  by: number,
): Promise<Issues.Val> {
  return (
    await callRepo(
      access,
      repoId,
      "POST",
      issuePath(number) + "/dependencies/blocked_by",
      { issue_id: by },
    )
  ).json<Issues.Val>();
}

/** `DELETE /issues/:n/dependencies/blocked_by/:m`: `by` no longer blocks it. The issue after. */
async function removeBlockedBy(
  access: CollabAccess,
  repoId: number,
  number: number,
  by: number,
): Promise<Issues.Val> {
  return (
    await callRepo(
      access,
      repoId,
      "DELETE",
      issuePath(number) + "/dependencies/blocked_by/" + String(by),
    )
  ).json<Issues.Val>();
}

/** `PUT /issues/:n/dependencies/blocked_by`: several taken off and put on, all or none. The issue after. */
async function changeBlockedBy(
  access: CollabAccess,
  repoId: number,
  number: number,
  change: Issues.BlockedByChange,
): Promise<Issues.Val> {
  return (
    await callRepo(
      access,
      repoId,
      "PUT",
      issuePath(number) + "/dependencies/blocked_by",
      change,
    )
  ).json<Issues.Val>();
}

// comments

/** `GET /issues/:n/comments`. */
async function listComments(
  access: CollabAccess,
  repoId: number,
  number: number,
  page: Repo.PageParams = {},
): Promise<Repo.Page<Issues.CommentVal>> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      issuePath(number) + "/comments" + pageQuery(page),
    )
  ).json<Repo.Page<Issues.CommentVal>>();
}

/** `GET /issues/:n/comments?last=N`: the last `last` comments (1..100), oldest first. */
async function listLastComments(
  access: CollabAccess,
  repoId: number,
  number: number,
  last: number,
): Promise<Repo.Page<Issues.CommentVal>> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      issuePath(number) + "/comments" + query({ last }),
    )
  ).json<Repo.Page<Issues.CommentVal>>();
}

/** `POST /issues/:n/comments`. */
async function commentOn(
  access: CollabAccess,
  repoId: number,
  number: number,
  comment: { readonly body: string } & Mentions & {
      /** How mentioned agents hear it: account id to "now" or "send" (judged by the Repo). */
      readonly reach?: { readonly [accountId: string]: Issues.ReachChoice };
    },
): Promise<Issues.CommentVal> {
  return (
    await callRepo(
      access,
      repoId,
      "POST",
      issuePath(number) + "/comments",
      comment,
    )
  ).json<Issues.CommentVal>();
}

/** `GET /issues/:n/timeline`: a page of items after `cursor` (a previous page's `next`). */
async function listTimeline(
  access: CollabAccess,
  repoId: number,
  number: number,
  page: Repo.PageParams = {},
): Promise<Repo.Page<Issues.TimelineItem>> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      issuePath(number) + "/timeline" + pageQuery(page),
    )
  ).json<Repo.Page<Issues.TimelineItem>>();
}

/**
 * `GET /issues/comments`: a page of the repository's comments, numbered issues' then issue files',
 * each oldest first; with `since` (epoch ms), only those changed at or after it.
 */
async function listRepoComments(
  access: CollabAccess,
  repoId: number,
  page: Repo.PageParams & { readonly since?: number | undefined } = {},
): Promise<Repo.Page<Issues.CommentVal>> {
  const asked = query({
    cursor: page.cursor ?? null,
    limit: page.limit ?? null,
    skip: skipOf(page),
    since: page.since ?? null,
  });
  return (
    await callRepo(access, repoId, "GET", "/issues/comments" + asked)
  ).json<Repo.Page<Issues.CommentVal>>();
}

/** `GET /issues/:n/events`: a page of an issue's events, oldest first. */
async function listEvents(
  access: CollabAccess,
  repoId: number,
  number: number,
  page: Repo.PageParams = {},
): Promise<Repo.Page<Issues.EventVal>> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      issuePath(number) + "/events" + pageQuery(page),
    )
  ).json<Repo.Page<Issues.EventVal>>();
}

/** `GET /issues/comments/:id`. */
async function getComment(
  access: CollabAccess,
  repoId: number,
  commentId: number,
): Promise<Issues.CommentVal> {
  return (
    await callRepo(access, repoId, "GET", commentPath(commentId))
  ).json<Issues.CommentVal>();
}

/** `PATCH /issues/comments/:id`. */
async function editComment(
  access: CollabAccess,
  repoId: number,
  commentId: number,
  edit: {
    readonly body: string;
    /** The text the edit began from: 409 when it has changed since. */
    readonly bodyWas?: string | undefined;
  } & Mentions,
): Promise<Issues.CommentVal> {
  return (
    await callRepo(access, repoId, "PATCH", commentPath(commentId), edit)
  ).json<Issues.CommentVal>();
}

/** `DELETE /issues/comments/:id`. */
async function deleteComment(
  access: CollabAccess,
  repoId: number,
  commentId: number,
): Promise<void> {
  await callRepo(access, repoId, "DELETE", commentPath(commentId));
}

// reactions

function reactionsPath(
  subject: "issue" | "issue-comment",
  subjectId: number,
): string {
  return (
    (subject === "issue" ? issuePath(subjectId) : commentPath(subjectId)) +
    "/reactions"
  );
}

/** `GET …/reactions` on an issue or a comment. */
async function listReactions(
  access: CollabAccess,
  repoId: number,
  subject: "issue" | "issue-comment",
  subjectId: number,
  page: Issues.ReactionsQuery = {},
): Promise<Repo.Page<Issues.ReactionVal>> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      reactionsPath(subject, subjectId) +
        query({
          cursor: page.cursor ?? null,
          limit: page.limit ?? null,
          skip: skipOf(page),
          content: page.content ?? null,
        }),
    )
  ).json<Repo.Page<Issues.ReactionVal>>();
}

/** `POST …/reactions`: the reaction, new or already there. */
async function react(
  access: CollabAccess,
  repoId: number,
  subject: "issue" | "issue-comment",
  subjectId: number,
  content: Issues.Reaction,
): Promise<Issues.ReactionMade> {
  const res = await callRepo(
    access,
    repoId,
    "POST",
    reactionsPath(subject, subjectId),
    { content },
  );
  // 201 a new one, 200 one the caller had already made (as GitHub answers).
  return {
    ...(await res.json<Issues.ReactionVal>()),
    created: res.status === 201,
  };
}

/** `DELETE …/reactions/:content`: the caller's own. */
async function unreact(
  access: CollabAccess,
  repoId: number,
  subject: "issue" | "issue-comment",
  subjectId: number,
  content: Issues.Reaction,
): Promise<void> {
  await callRepo(
    access,
    repoId,
    "DELETE",
    reactionsPath(subject, subjectId) + "/" + seg(content),
  );
}

// labels and milestones

/** `GET /labels`: a page by name, or by when each was made, either way up. */
async function listLabels(
  access: CollabAccess,
  repoId: number,
  page: Repo.PageParams = {},
  order?: {
    readonly sort: "name" | "created";
    readonly direction: "asc" | "desc";
  },
): Promise<Repo.Page<Issues.LabelVal>> {
  // By name, ascending, is the Repo's own order: left off the wire.
  const plain =
    order === undefined || (order.sort === "name" && order.direction === "asc");
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/labels" +
        query({
          cursor: page.cursor ?? null,
          limit: page.limit ?? null,
          skip: skipOf(page),
          sort: plain ? null : order.sort,
          direction: plain ? null : order.direction,
        }),
    )
  ).json<Repo.Page<Issues.LabelVal>>();
}

/** `GET /labels?q=`: a picker narrowed past its first page. */
async function pickLabels(
  access: CollabAccess,
  repoId: number,
  q: string,
  limit?: number,
): Promise<Issues.Picker<Issues.LabelVal>> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/labels" + query({ q, limit: limit ?? null }),
    )
  ).json<Issues.Picker<Issues.LabelVal>>();
}

/** `GET /milestones?q=&state=`: milestones in `state` (open unless given) whose title contains `q`, with the total. */
async function pickMilestones(
  access: CollabAccess,
  repoId: number,
  q: string,
  limit?: number,
  state?: "open" | "closed" | "all",
): Promise<Issues.Picker<Issues.MilestoneVal>> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/milestones" + query({ q, limit: limit ?? null, state: state ?? null }),
    )
  ).json<Issues.Picker<Issues.MilestoneVal>>();
}

/** `GET /issues/:n/lists`: the triage pickers narrowed by `q`, and the issue's picks. */
async function readLists(
  access: CollabAccess,
  repoId: number,
  number: number,
  q: string,
  limit?: number,
): Promise<Issues.Lists> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/issues/" + seg(number) + "/lists" + query({ q, limit: limit ?? null }),
    )
  ).json<Issues.Lists>();
}

/** `GET /labels/:name`: a label by its name. */
async function getLabel(
  access: CollabAccess,
  repoId: number,
  name: string,
): Promise<Issues.LabelVal> {
  return (
    await callRepo(access, repoId, "GET", "/labels/" + seg(name))
  ).json<Issues.LabelVal>();
}

/** `GET /milestones/:n`: a milestone by its number. */
async function getMilestone(
  access: CollabAccess,
  repoId: number,
  number: number,
): Promise<Issues.MilestoneVal> {
  return (
    await callRepo(access, repoId, "GET", "/milestones/" + seg(number))
  ).json<Issues.MilestoneVal>();
}

/** `PUT /labels/:name`: create, or edit (rename with `newName`). */
async function saveLabel(
  access: CollabAccess,
  repoId: number,
  save: Issues.LabelSave,
): Promise<Issues.LabelVal> {
  const { name, ...body } = save;
  return (
    await callRepo(access, repoId, "PUT", "/labels/" + seg(name), body)
  ).json<Issues.LabelVal>();
}

/** `DELETE /labels/:name`. */
async function deleteLabel(
  access: CollabAccess,
  repoId: number,
  name: string,
): Promise<void> {
  await callRepo(access, repoId, "DELETE", "/labels/" + seg(name));
}

/** `GET /milestones`. */
async function listMilestones(
  access: CollabAccess,
  repoId: number,
  state: Issues.State | "all",
  page: Repo.PageParams = {},
): Promise<Repo.Page<Issues.MilestoneVal>> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/milestones" +
        query({
          state,
          cursor: page.cursor ?? null,
          limit: page.limit ?? null,
          skip: skipOf(page),
        }),
    )
  ).json<Repo.Page<Issues.MilestoneVal>>();
}

/** `POST /milestones` (no number) or `PATCH /milestones/:n`. */
async function saveMilestone(
  access: CollabAccess,
  repoId: number,
  save: Issues.MilestoneSave,
): Promise<Issues.MilestoneVal> {
  const { number, ...body } = save;
  return (
    await callRepo(
      access,
      repoId,
      number === undefined ? "POST" : "PATCH",
      number === undefined ? "/milestones" : "/milestones/" + seg(number),
      body,
    )
  ).json<Issues.MilestoneVal>();
}

/** `DELETE /milestones/:n`. */
async function deleteMilestone(
  access: CollabAccess,
  repoId: number,
  number: number,
): Promise<void> {
  await callRepo(access, repoId, "DELETE", "/milestones/" + seg(number));
}

// bodies, history

/** `GET /issues/link-facts`: which `#n` exist here and which are pulls. */
async function linkFacts(
  access: CollabAccess,
  repoId: number,
  numbers: readonly number[],
): Promise<Issues.LinkFacts> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/issues/link-facts" + query({ numbers }),
    )
  ).json<Issues.LinkFacts>();
}

/** `GET /issues/texts`: the text of each of `numbers` that's here. */
async function issueTexts(
  access: CollabAccess,
  repoId: number,
  numbers: readonly number[],
): Promise<Issues.Texts> {
  return (
    await callRepo(access, repoId, "GET", "/issues/texts" + query({ numbers }))
  ).json<Issues.Texts>();
}

/** `GET /issues/versions`: a thing's history, newest first. */
async function listVersions(
  access: CollabAccess,
  repoId: number,
  thing: string,
  page: { readonly before?: number; readonly limit?: number } = {},
): Promise<{ readonly items: readonly VersionSummary[] }> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/issues/versions" +
        query({
          thing,
          before: page.before ?? null,
          limit: page.limit ?? null,
        }),
    )
  ).json<{ readonly items: readonly VersionSummary[] }>();
}

/** `POST /issues/versions/restore`. */
async function restoreVersion(
  access: CollabAccess,
  repoId: number,
  restore: Issues.Restore,
): Promise<void> {
  await callRepo(access, repoId, "POST", "/issues/versions/restore", restore);
}

export type { CollabAccess, Mentions, Method };
export {
  subscribeIssue,
  listSubscriptions,
  callRepo,
  listIssues as list,
  similarIssues as similar,
  issueTexts as texts,
  openIssue as open,
  getIssue as get,
  readIssuePage as page,
  editIssue as edit,
  promoteItem as promote,
  importIssue,
  lockIssue as lock,
  labelIssue as label,
  unlabelIssue as unlabel,
  assignIssue as assign,
  listSubIssues,
  getParent,
  getFamily,
  addSubIssue,
  removeSubIssue,
  moveSubIssue,
  takeParentElsewhere,
  dropParentElsewhere,
  addSubIssueElsewhere,
  removeSubIssueElsewhere,
  subIssueOf,
  listDependencies,
  addDependencyElsewhere,
  dropDependencyElsewhere,
  addBlockedByElsewhere,
  addBlockedBy,
  removeBlockedBy,
  changeBlockedBy,
  listComments,
  listLastComments,
  commentOn,
  listTimeline,
  listRepoComments,
  listEvents,
  getLabel,
  getMilestone,
  getComment,
  editComment,
  deleteComment,
  listReactions,
  react,
  unreact,
  listLabels,
  pickLabels,
  pickMilestones,
  readLists,
  saveLabel,
  deleteLabel,
  listMilestones,
  saveMilestone,
  deleteMilestone,
  linkFacts,
  listVersions,
  restoreVersion,
};
