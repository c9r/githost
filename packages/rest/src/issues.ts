// Issues (docs/api/v3.md): an issue, its comments and reactions, and the repository's labels and
// milestones, as GitHub's REST answers them. The Repo object does each write on the caller's seal
// and decides who may (its not-found covers a repository the caller can't read); rest turns
// GitHub's bodies into Repo's (logins into account ids, in the same directory batch as the
// repository) and shapes the answers with the names in one more.
//
// Each write: the repository and the logins it names (1), the Repo object (1), the answer's names
// (1).

import { issueOf } from "@githost/github-shapes/ids";
import {
  repoByName,
  reposByNamesAndIds,
  type DirectoryRepo,
} from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import {
  commentShape,
  issueShape,
  labelShape,
  milestoneShape,
  REACTIONS,
  type Reaction,
} from "@githost/github-shapes/issues";
import { actor, repoApiUrl, type Shaping } from "@githost/github-shapes/people";
import { simpleUser, type Account } from "@githost/github-shapes/users";
import { iso } from "@githost/github-shapes/time";
import * as IssuesClient from "@githost/repo/issues-client";
import type * as Issues from "@githost/repo/issues";
import type { Deps } from "./deps.ts";
import { count, flag, invalid, oneOf, text, texts, type Body } from "./body.ts";
import { namesOf, notFound, repoAndMentions, writeNames } from "./names.ts";
import {
  cursorOf,
  idKeyOf,
  keyOf,
  limitOf,
  spanOf,
  type Page,
  type PageQuery,
} from "./page.ts";
import {
  type BodyMedia,
  RENDER_CALLS,
  type Rendered,
  withBodies,
  withOneBody,
} from "./rendered.ts";

/** Each function's subrequests at most: directory queries and Domain calls together. */
export const BOUNDS = {
  createIssue: 3,
  getIssue: 3 + RENDER_CALLS,
  editIssue: 3,
  createComment: 3,
  listComments: 3 + RENDER_CALLS,
  createReaction: 3,
  createLabel: 2,
  createMilestone: 3,
  listIssues: 3,
  listRepoComments: 3,
  getComment: 3 + RENDER_CALLS,
  editComment: 3,
  deleteComment: 2,
  listReactions: 3,
  deleteReaction: 2,
  listIssueLabels: 2,
  setIssueLabels: 2,
  removeIssueLabel: 2,
  assignIssue: 3,
  listSubIssues: 3 + 4,
  getParent: 4,
  addSubIssue: 5,
  removeSubIssue: 3,
  listDependencies: 3 + 4,
  addBlockedBy: 5,
  removeBlockedBy: 3,
  reprioritizeSubIssue: 3,
  importIssue: 3,
  lockIssue: 2,
  listEvents: 3 + 5,
  listTimeline: 3 + 5,
  listLabels: 2,
  getLabel: 2,
  editLabel: 3,
  deleteLabel: 2,
  listMilestones: 3,
  getMilestone: 3,
  editMilestone: 3,
  deleteMilestone: 2,
} as const;

export type { Body } from "./body.ts";

/** `milestone`: a number, or null to clear; undefined when absent. */
function milestoneOf(b: Body): number | null | undefined {
  const v = b["milestone"];
  if (v === undefined) return undefined;
  if (v === null) return null;
  if (typeof v === "number" && Number.isSafeInteger(v) && v > 0) return v;
  throw invalid("milestone must be a number or null");
}

/** `type`: an issue type's name, or null to take it off; undefined when absent. */
function typeOf(b: Body): string | null | undefined {
  const v = b["type"];
  if (v === undefined) return undefined;
  if (v === null) return null;
  if (typeof v === "string" && v.trim() !== "") return v.trim();
  throw invalid("type must be an issue type's name or null");
}

/** The assignees a body names, GitHub's `assignees` or its older single `assignee`. */
function assigneeLogins(b: Body): string[] | undefined {
  const list = texts(b, "assignees");
  const one = text(b, "assignee");
  if (list === undefined && one === undefined) return undefined;
  return [...(list ?? []), ...(one === undefined ? [] : [one])];
}

const idsOf = (
  logins: readonly string[] | undefined,
  ids: Map<string, number>,
): number[] | undefined => logins?.map((l) => ids.get(l.toLowerCase()) ?? 0);

/** An actor's ids: the account, and for an agent the account it acted for. */
const actorIds = (a: { accountId: number; ownerId: number | null } | null) =>
  a === null
    ? []
    : a.ownerId === null
      ? [a.accountId]
      : [a.accountId, a.ownerId];

/** What the shapes need for `repo`, the names of `accountIds` read in one batch. */
async function shaping(
  deps: Deps,
  repo: DirectoryRepo,
  accountIds: readonly number[],
): Promise<Shaping> {
  const names = await namesOf(deps, [], accountIds);
  return {
    origin: deps.origin,
    repo: { id: repo.id, owner: repo.owner, name: repo.name },
    people: (id: number): Account =>
      names.accounts.get(id) ?? { id, login: "ghost", type: "User" },
  };
}

const issueIds = (i: Issues.Val): number[] => [
  ...actorIds(i.author),
  ...actorIds(i.closedBy),
  ...i.assignees,
  ...(i.milestone === null ? [] : actorIds(i.milestone.creator)),
];

/** A comment's author, and the agents it asked to look now. */
const commentIds = (c: Issues.CommentVal): number[] => [
  ...actorIds(c.author),
  ...(c.reach ?? []).map((m) => m.accountId),
  ...(c.mentioned ?? []).map((m) => m.accountId),
];

/** The caller, named beside a page's people when its comments mention agents (mentionedFor). */
const viewerIds = (
  deps: Deps,
  comments: readonly Issues.CommentVal[],
): number[] =>
  deps.viewer !== undefined && comments.some((c) => c.mentioned !== undefined)
    ? [deps.viewer.accountId]
    : [];

/**
 * A comment as the caller may see whom it mentioned and whether each heard it (program#379): all of
 * them to its author, or to the person an author agent works for; to anyone else, the agents they
 * own (`owner/…`) and their own entry, if they were mentioned themselves; to a stranger, none.
 */
function mentionedFor(
  deps: Deps,
  s: Shaping,
  c: Issues.CommentVal,
): Issues.CommentVal {
  const { mentioned, ...rest } = c;
  if (mentioned === undefined) return c;
  const v = deps.viewer;
  if (v === undefined) return rest;
  if (v.accountId === c.author.accountId || v.accountId === c.author.ownerId)
    return c;
  const mine = s.people(v.accountId).login.toLowerCase() + "/";
  const own = mentioned.filter(
    (m) =>
      m.accountId === v.accountId ||
      s.people(m.accountId).login.toLowerCase().startsWith(mine),
  );
  return own.length === 0 ? rest : { ...rest, mentioned: own };
}

/** A comment shaped for the caller. */
const commentFor = (deps: Deps, s: Shaping, c: Issues.CommentVal) =>
  commentShape(s, mentionedFor(deps, s, c));

const collab = (deps: Deps) => deps.collab;

/**
 * `POST /repos/:owner/:repo/issues {title, body?, labels?, assignees?, milestone?, type?}`: an issue,
 * opened on the caller's seal. 3 calls.
 */
export async function createIssue(
  deps: Deps,
  owner: string,
  name: string,
  b: Body,
) {
  const title = text(b, "title");
  if (title === undefined || title.trim() === "")
    throw invalid("title is required");
  const assignees = assigneeLogins(b);
  const body = text(b, "body");
  const { repo, ids, mentionsIn } = await writeNames(
    deps,
    owner,
    name,
    assignees ?? [],
    [body],
  );
  const issue = await IssuesClient.open(collab(deps), repo.id, {
    title,
    body,
    labels: texts(b, "labels"),
    assignees: idsOf(assignees, ids),
    milestone: milestoneOf(b),
    type: typeOf(b),
    ...mentionsIn(body),
  });
  return issueShape(await shaping(deps, repo, issueIds(issue)), issue);
}

/** `GET /repos/:owner/:repo/issues/:number`. 3 calls. */
export async function getIssue(
  deps: Deps,
  owner: string,
  name: string,
  number: number,
  /** GitHub's `Accept` media: its body as `body_text` or `body_html` too or instead (≤3 calls more). */
  media: BodyMedia = "raw",
) {
  const repo = await repoByName(deps.directory, owner, name);
  if (repo === undefined) throw notFound();
  const issue = await IssuesClient.get(collab(deps), repo.id, number);
  const shaped = issueShape(await shaping(deps, repo, issueIds(issue)), issue);
  return await withOneBody(deps, repo, shaped, issue.body, media);
}

const STATES = ["open", "closed"] as const;
const REASONS = ["completed", "not_planned", "reopened", "duplicate"] as const;

/**
 * `PATCH /repos/:owner/:repo/issues/:number {title?, body?, state?, state_reason?, labels?,
 * assignees?, milestone?, type?}`. 3 calls.
 */
export async function editIssue(
  deps: Deps,
  owner: string,
  name: string,
  number: number,
  b: Body,
) {
  const assignees = assigneeLogins(b);
  const body = text(b, "body");
  const { repo, ids, mentionsIn } = await writeNames(
    deps,
    owner,
    name,
    assignees ?? [],
    [body],
  );
  const issue = await IssuesClient.edit(collab(deps), repo.id, number, {
    title: text(b, "title"),
    body,
    ...mentionsIn(body),
    state: oneOf(b, "state", STATES),
    stateReason:
      b["state_reason"] === null ? null : oneOf(b, "state_reason", REASONS),
    labels: texts(b, "labels"),
    assignees: idsOf(assignees, ids),
    milestone: milestoneOf(b),
    type: typeOf(b),
  });
  return issueShape(await shaping(deps, repo, issueIds(issue)), issue);
}

/**
 * `POST /repos/:owner/:repo/issues/:number/comments {body}`. 3 calls.
 */
export async function createComment(
  deps: Deps,
  owner: string,
  name: string,
  number: number,
  b: Body,
) {
  const body = text(b, "body");
  if (body === undefined || body === "") throw invalid("body is required");
  const { repo, mentionsIn } = await repoAndMentions(deps, owner, name, [body]);
  const comment = await IssuesClient.commentOn(collab(deps), repo.id, number, {
    body,
    ...mentionsIn(body),
  });
  return commentFor(
    deps,
    await shaping(deps, repo, [
      ...commentIds(comment),
      ...viewerIds(deps, [comment]),
    ]),
    comment,
  );
}

/** `GET /repos/:owner/:repo/issues/:number/comments`: a page of the comments, oldest first. 3 calls. */
export async function listComments(
  deps: Deps,
  owner: string,
  name: string,
  number: number,
  q: PageQuery,
  /** GitHub's `Accept` media: each body as `body_text` or `body_html` too or instead (≤3 calls more). */
  media: BodyMedia = "raw",
): Promise<Page<Rendered<ReturnType<typeof commentShape>>>> {
  const { limit, skip } = spanOf(q);
  const cursor = keyOf(q, "pulls");
  const repo = await repoByName(deps.directory, owner, name);
  if (repo === undefined) throw notFound();
  const page = await IssuesClient.listComments(collab(deps), repo.id, number, {
    cursor,
    limit,
    skip,
  });
  const s = await shaping(deps, repo, [
    ...page.items.flatMap(commentIds),
    ...viewerIds(deps, page.items),
  ]);
  return {
    items: await withBodies(
      deps,
      repo,
      page.items.map((c) => commentFor(deps, s, c)),
      page.items.map((c) => c.body),
      media,
    ),
    next: page.next === null ? null : cursorOf("pulls", page.next),
  };
}

/**
 * `POST /repos/:owner/:repo/issues/:number/reactions` and
 * `POST /repos/:owner/:repo/issues/comments/:id/reactions {content}`: the caller's reaction, and
 * whether it's new (201) or one they'd already made (200, as GitHub answers). 3 calls.
 */
export async function createReaction(
  deps: Deps,
  owner: string,
  name: string,
  subject: "issue" | "issue-comment",
  subjectId: number,
  b: Body,
) {
  const content = oneOf<Reaction>(b, "content", REACTIONS);
  if (content === undefined) throw invalid("content is required");
  const repo = await repoByName(deps.directory, owner, name);
  if (repo === undefined) throw notFound();
  const r = await IssuesClient.react(
    collab(deps),
    repo.id,
    subject,
    subjectId,
    content,
  );
  const s = await shaping(deps, repo, [r.account]);
  return { reaction: reactionShape(s, r), created: r.created };
}

/** `POST /repos/:owner/:repo/labels {name, color?, description?}`. 2 calls. */
export async function createLabel(
  deps: Deps,
  owner: string,
  name: string,
  b: Body,
) {
  const label = text(b, "name");
  if (label === undefined || label === "") throw invalid("name is required");
  const repo = await repoByName(deps.directory, owner, name);
  if (repo === undefined) throw notFound();
  const saved = await IssuesClient.saveLabel(collab(deps), repo.id, {
    name: label,
    color: text(b, "color")?.replace(/^#/, ""),
    description: text(b, "description"),
  });
  return labelShape(
    {
      origin: deps.origin,
      repo: { id: repo.id, owner: repo.owner, name: repo.name },
      people: (id) => ({ id, login: "ghost", type: "User" }),
    },
    saved,
  );
}

/** `POST /repos/:owner/:repo/milestones {title, state?, description?, due_on?}`. 3 calls. */
export async function createMilestone(
  deps: Deps,
  owner: string,
  name: string,
  b: Body,
) {
  const title = text(b, "title");
  if (title === undefined || title === "") throw invalid("title is required");
  const due = text(b, "due_on");
  const dueOn = due === undefined ? undefined : Date.parse(due);
  if (dueOn !== undefined && Number.isNaN(dueOn))
    throw invalid("due_on must be an ISO 8601 time");
  const repo = await repoByName(deps.directory, owner, name);
  if (repo === undefined) throw notFound();
  const m = await IssuesClient.saveMilestone(collab(deps), repo.id, {
    title,
    description: text(b, "description"),
    dueOn,
    state: oneOf(b, "state", STATES),
  });
  return milestoneShape(await shaping(deps, repo, actorIds(m.creator)), m);
}

// ---- A-417: the rest of GitHub's issue surface ----

/** GitHub's issue list filters, as read from the query. */
export interface IssueListQuery extends PageQuery {
  readonly state: string | null;
  readonly labels: string | null;
  readonly assignee: string | null;
  readonly creator: string | null;
  readonly mentioned: string | null;
  readonly milestone: string | null;
  /** An issue type's name, `none` or `*`. */
  readonly type: string | null;
  readonly since: string | null;
  readonly sort: string | null;
  readonly direction: string | null;
}

const LIST_STATES = ["open", "closed", "all"] as const;
const SORTS = ["created", "updated", "comments"] as const;
const DIRECTIONS = ["asc", "desc"] as const;

/** `value` if it is one of `values`; 422 naming `key` otherwise; undefined for null. */
function among<T extends string>(
  key: string,
  value: string | null,
  values: readonly T[],
): T | undefined {
  if (value === null) return undefined;
  const found = values.find((v) => v === value);
  if (found === undefined)
    throw invalid(key + " must be one of " + values.join(", "));
  return found;
}

/**
 * `GET /repos/:owner/:repo/issues`: a page of issues and pull requests, as GitHub lists them, with
 * its filters. The logins it names are read with the repository, in one directory batch; an unknown
 * one matches nothing. 3 calls.
 */
export async function listIssues(
  deps: Deps,
  owner: string,
  name: string,
  q: IssueListQuery,
): Promise<Page<ReturnType<typeof issueShape>>> {
  const { limit, skip } = spanOf(q);
  const cursor = keyOf(q, "pulls");
  const state = among("state", q.state, LIST_STATES) ?? "open";
  const sort = among("sort", q.sort, SORTS);
  const direction = among("direction", q.direction, DIRECTIONS);
  const since = q.since === null ? undefined : Date.parse(q.since);
  if (since !== undefined && Number.isNaN(since))
    throw invalid("since must be an ISO 8601 time");
  const assignee = q.assignee;
  const people = [
    ...(assignee === null || assignee === "none" || assignee === "*"
      ? []
      : [assignee]),
    ...(q.creator === null ? [] : [q.creator]),
    ...(q.mentioned === null ? [] : [q.mentioned]),
  ];
  const { repo, ids } = await writeNames(deps, owner, name, people);
  const idOf = (login: string): number => ids.get(login.toLowerCase()) ?? 0;
  let milestone: number | "none" | "any" | undefined;
  if (q.milestone === null) milestone = undefined;
  else if (q.milestone === "none") milestone = "none";
  else if (q.milestone === "*") milestone = "any";
  else if (/^[1-9]\d{0,15}$/.test(q.milestone)) milestone = Number(q.milestone);
  else throw invalid("milestone must be a number, none or *");
  const list = await IssuesClient.list(collab(deps), repo.id, {
    cursor,
    limit,
    skip,
    state,
    labels:
      q.labels === null
        ? undefined
        : q.labels
            .split(",")
            .map((l) => l.trim())
            .filter((l) => l !== ""),
    assignee:
      assignee === null
        ? undefined
        : assignee === "none"
          ? "none"
          : assignee === "*"
            ? "any"
            : idOf(assignee),
    author: q.creator === null ? undefined : idOf(q.creator),
    mentioned: q.mentioned === null ? undefined : idOf(q.mentioned),
    milestone,
    type: q.type === null ? undefined : q.type,
    since,
    sort,
    direction,
    pulls: true,
    files: true,
  });
  const s = await shaping(deps, repo, list.items.flatMap(issueIds));
  return {
    items: list.items.map((i) => issueShape(s, i)),
    next: list.next === null ? null : cursorOf("pulls", list.next),
  };
}

/** `GET /repos/:owner/:repo/issues/comments`: a page of the repository's comments. 3 calls. */
export async function listRepoComments(
  deps: Deps,
  owner: string,
  name: string,
  q: PageQuery,
  /** GitHub's `since`: only comments changed at or after it (ISO 8601). */
  sinceAsked: string | null = null,
): Promise<Page<ReturnType<typeof commentShape>>> {
  const { limit, skip } = spanOf(q);
  const cursor = keyOf(q, "pulls");
  const since = sinceAsked === null ? undefined : Date.parse(sinceAsked);
  if (since !== undefined && Number.isNaN(since))
    throw invalid("since must be an ISO 8601 time");
  const repo = await repoByName(deps.directory, owner, name);
  if (repo === undefined) throw notFound();
  const page = await IssuesClient.listRepoComments(collab(deps), repo.id, {
    cursor,
    limit,
    skip,
    since,
  });
  const s = await shaping(deps, repo, [
    ...page.items.flatMap(commentIds),
    ...viewerIds(deps, page.items),
  ]);
  return {
    items: page.items.map((c) => commentFor(deps, s, c)),
    next: page.next === null ? null : cursorOf("pulls", page.next),
  };
}

/** `GET /repos/:owner/:repo/issues/comments/:id`. 3 calls, and ≤3 more for `body_html`. */
export async function getComment(
  deps: Deps,
  owner: string,
  name: string,
  commentId: number,
  /** GitHub's `Accept` media: its body as `body_text` or `body_html` too or instead (≤3 calls more). */
  media: BodyMedia = "raw",
) {
  const repo = await repoByName(deps.directory, owner, name);
  if (repo === undefined) throw notFound();
  const c = await IssuesClient.getComment(collab(deps), repo.id, commentId);
  const shaped = commentFor(
    deps,
    await shaping(deps, repo, [...commentIds(c), ...viewerIds(deps, [c])]),
    c,
  );
  return await withOneBody(deps, repo, shaped, c.body, media);
}

/** `PATCH /repos/:owner/:repo/issues/comments/:id {body}`: its author or triage. 3 calls. */
export async function editComment(
  deps: Deps,
  owner: string,
  name: string,
  commentId: number,
  b: Body,
) {
  const body = text(b, "body");
  if (body === undefined || body === "") throw invalid("body is required");
  const { repo, mentionsIn } = await repoAndMentions(deps, owner, name, [body]);
  const c = await IssuesClient.editComment(collab(deps), repo.id, commentId, {
    body,
    ...mentionsIn(body),
  });
  return commentFor(
    deps,
    await shaping(deps, repo, [...commentIds(c), ...viewerIds(deps, [c])]),
    c,
  );
}

/** `DELETE /repos/:owner/:repo/issues/comments/:id`. 2 calls. */
export async function deleteComment(
  deps: Deps,
  owner: string,
  name: string,
  commentId: number,
): Promise<void> {
  const repo = await repoByName(deps.directory, owner, name);
  if (repo === undefined) throw notFound();
  await IssuesClient.deleteComment(collab(deps), repo.id, commentId);
}

/**
 * A reaction's id: Repo keys a reaction by its subject, person and content, and GitHub wants a
 * number, so the id is its time and its content's place in REACTIONS, which DELETE reads back.
 */
const reactionId = (r: Issues.ReactionVal): number =>
  r.at * REACTIONS.length + REACTIONS.indexOf(r.content);

/** The content a reaction's id names, or undefined for an id this host never gave. */
export const reactionContent = (id: number): Reaction | undefined =>
  REACTIONS[id % REACTIONS.length];

export function reactionShape(s: Shaping, r: Issues.ReactionVal) {
  return {
    id: reactionId(r),
    node_id: btoa("REA_" + String(reactionId(r))),
    user: simpleUser(s.origin, s.people(r.account)),
    content: r.content,
    created_at: iso(r.at),
  };
}

/**
 * `GET /repos/:owner/:repo/issues/:number/reactions` and `…/issues/comments/:id/reactions
 * ?content=`: the subject's reactions, the first `per_page`, newest first. 3 calls.
 */
export async function listReactions(
  deps: Deps,
  owner: string,
  name: string,
  subject: "issue" | "issue-comment",
  subjectId: number,
  content: string | null,
  q: PageQuery,
): Promise<Page<ReturnType<typeof reactionShape>>> {
  const { limit, skip } = spanOf(q);
  const only = among<Reaction>("content", content, REACTIONS);
  const repo = await repoByName(deps.directory, owner, name);
  if (repo === undefined) throw notFound();
  const page = await IssuesClient.listReactions(
    collab(deps),
    repo.id,
    subject,
    subjectId,
    { cursor: keyOf(q, "reactions"), limit, skip, content: only },
  );
  const items = page.items;
  const s = await shaping(
    deps,
    repo,
    items.map((r) => r.account),
  );
  return {
    items: items.map((r) => reactionShape(s, r)),
    next: page.next === null ? null : cursorOf("reactions", page.next),
  };
}

/**
 * `DELETE /repos/:owner/:repo/issues/:number/reactions/:id` and `…/comments/:id/reactions/:id`:
 * the caller's reaction of the content the id names (reactionId). 2 calls.
 */
export async function deleteReaction(
  deps: Deps,
  owner: string,
  name: string,
  subject: "issue" | "issue-comment",
  subjectId: number,
  id: number,
): Promise<void> {
  const content = reactionContent(id);
  if (content === undefined) throw notFound();
  const repo = await repoByName(deps.directory, owner, name);
  if (repo === undefined) throw notFound();
  await IssuesClient.unreact(
    collab(deps),
    repo.id,
    subject,
    subjectId,
    content,
  );
}

/** A label shaping with no people: a label names none. */
const labelShaping = (deps: Deps, repo: DirectoryRepo): Shaping => ({
  origin: deps.origin,
  repo: { id: repo.id, owner: repo.owner, name: repo.name },
  people: (id) => ({ id, login: "ghost", type: "User" }),
});

/** `GET /repos/:owner/:repo/issues/:number/labels`: the issue's labels. 2 calls. */
export async function listIssueLabels(
  deps: Deps,
  owner: string,
  name: string,
  number: number,
) {
  const repo = await repoByName(deps.directory, owner, name);
  if (repo === undefined) throw notFound();
  const issue = await IssuesClient.get(collab(deps), repo.id, number);
  const s = labelShaping(deps, repo);
  return issue.labels.map((l) => labelShape(s, l));
}

/** The label names a labels body gives: `{labels: [...]}`, names or `{name}`s. */
function labelNames(b: Body): string[] {
  const names = texts(b, "labels");
  if (names === undefined) throw invalid("labels is required");
  return names;
}

/**
 * `POST` (add) and `PUT` (replace) `/repos/:owner/:repo/issues/:number/labels {labels}`, and
 * `DELETE …/labels` (none): the issue's labels after. Unknown names are created, as GitHub does.
 * 2 calls.
 */
export async function setIssueLabels(
  deps: Deps,
  owner: string,
  name: string,
  number: number,
  mode: "add" | "replace" | "clear",
  b: Body,
) {
  const names = mode === "clear" ? [] : labelNames(b);
  const repo = await repoByName(deps.directory, owner, name);
  if (repo === undefined) throw notFound();
  const issue = await IssuesClient.label(
    collab(deps),
    repo.id,
    number,
    names,
    mode === "add" ? "add" : "replace",
  );
  const s = labelShaping(deps, repo);
  return issue.labels.map((l) => labelShape(s, l));
}

/** `DELETE /repos/:owner/:repo/issues/:number/labels/:name`: the issue's labels after. 2 calls. */
export async function removeIssueLabel(
  deps: Deps,
  owner: string,
  name: string,
  number: number,
  label: string,
) {
  const repo = await repoByName(deps.directory, owner, name);
  if (repo === undefined) throw notFound();
  const issue = await IssuesClient.unlabel(
    collab(deps),
    repo.id,
    number,
    label,
  );
  const s = labelShaping(deps, repo);
  return issue.labels.map((l) => labelShape(s, l));
}

/**
 * `POST` and `DELETE /repos/:owner/:repo/issues/:number/assignees {assignees}`: the issue after.
 * The logins are read with the repository (1), the Repo assigns (1), the names (1). 3 calls.
 */
export async function assignIssue(
  deps: Deps,
  owner: string,
  name: string,
  number: number,
  mode: "add" | "remove",
  b: Body,
) {
  const logins = texts(b, "assignees") ?? [];
  const { repo, ids } = await writeNames(deps, owner, name, logins);
  const issue = await IssuesClient.assign(
    collab(deps),
    repo.id,
    number,
    // An unknown login names no one: nobody to add, nobody to remove.
    logins.flatMap((l) => {
      const id = ids.get(l.toLowerCase());
      return id === undefined ? [] : [id];
    }),
    mode,
  );
  return issueShape(await shaping(deps, repo, issueIds(issue)), issue);
}

// ---- sub-issues ----
//
// GitHub names a sub-issue by its `id`, so `sub_issue_id`, `after_id` and `before_id` are ids, which
// say their repository too (github-shapes' issueId). A sub-issue may be in another repository of the
// parent's owner, as on GitHub. Each repository keeps its own end of such a link, and the link is
// there only while both ends agree (the Repo's issues-subs.ts), so a write writes both ends, each on
// the caller's seal (triage on both), and a read checks the other end as the reader: an issue in a
// repository the reader can't open is left out, saying nothing of it.

/** The most other repositories one read of sub-issues opens: their issues past it are left out. */
export const MAX_OTHER_REPOS = 4;

/**
 * The issue an `id` names: its repository and number. A bare number is refused, or it would name
 * this repository's issue of that number, whichever was meant.
 */
function keyOfId(key: string, id: number): { repoId: number; number: number } {
  const named = issueOf(id);
  if (named === undefined)
    throw invalid(
      key + " is an issue's id, as its JSON gives it, and not its number",
    );
  return named;
}

/** A body's issue id, required: here (`repoId` null) or in another repository. */
function subKeyIn(
  repo: DirectoryRepo,
  b: Body,
  key: string,
): Issues.SubIssueKey {
  const id = count(b, key);
  if (id === undefined) throw invalid(key + " is required");
  const named = keyOfId(key, id);
  return {
    repoId: named.repoId === repo.id ? null : named.repoId,
    number: named.number,
  };
}

/** The issue a write answers (the parent, as GitHub's sub-issue writes answer it), shaped. */
async function shapedIssue(deps: Deps, repo: DirectoryRepo, issue: Issues.Val) {
  return issueShape(await shaping(deps, repo, issueIds(issue)), issue);
}

/** One refusal for an issue elsewhere that isn't there, can't be read, or has another owner. */
const notLinkable = (key: string) =>
  invalid(key + " names no issue you can read in a repository of this owner");

/** A call's 404 as `instead`; anything else as it was. */
async function or404<T>(call: Promise<T>, instead: () => Error): Promise<T> {
  try {
    return await call;
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) throw instead();
    throw error;
  }
}

/** A read of another repository as the reader: undefined where they can't open it (404 or 403). */
async function readable<T>(call: Promise<T>): Promise<T | undefined> {
  try {
    return await call;
  } catch (error) {
    if (
      error instanceof HttpError &&
      (error.status === 404 || error.status === 403)
    )
      return undefined;
    throw error;
  }
}

/**
 * `GET /repos/:owner/:repo/issues/:number/sub_issues`: its sub-issues in their order. A parent has at
 * most 100, so a page number reaches them all. Those in other repositories are read there as the
 * reader, at most MAX_OTHER_REPOS repositories a page, and kept where that end still names this
 * parent. 3 calls, and one for each other repository.
 */
export async function listSubIssues(
  deps: Deps,
  owner: string,
  name: string,
  number: number,
  q: PageQuery,
): Promise<Page<ReturnType<typeof issueShape>>> {
  const span = spanOf({ ...q, cursor: undefined });
  const skip = q.cursor === undefined ? span.skip : idKeyOf(q);
  const repo = await repoByName(deps.directory, owner, name);
  if (repo === undefined) throw notFound();
  const page = await IssuesClient.listSubIssues(collab(deps), repo.id, number, {
    limit: span.limit,
    skip,
  });
  const away = new Map<number, number[]>();
  for (const k of page.order)
    if (k.repoId !== null)
      away.set(k.repoId, [...(away.get(k.repoId) ?? []), k.number]);
  const opened = await Promise.all(
    [...away].slice(0, MAX_OTHER_REPOS).map(async ([repoId, numbers]) => {
      const list = await readable(
        IssuesClient.list(collab(deps), repoId, {
          numbers,
          state: "all",
          limit: numbers.length,
        }),
      );
      return (list?.items ?? []).filter(
        (i) =>
          i.parentElsewhere?.repoId === repo.id &&
          i.parentElsewhere.number === number,
      );
    }),
  );
  const elsewhere = new Map(
    opened
      .flat()
      .map((i): [string, Issues.Val] => [
        String(i.repoId) + "#" + String(i.number),
        i,
      ]),
  );
  const here = new Map(page.items.map((i) => [i.number, i]));
  const issues = page.order.flatMap((k) => {
    const i =
      k.repoId === null
        ? here.get(k.number)
        : elsewhere.get(String(k.repoId) + "#" + String(k.number));
    return i === undefined ? [] : [i];
  });
  const names = await namesOf(
    deps,
    [...new Set(issues.map((i) => i.repoId))].filter((id) => id !== repo.id),
    issues.flatMap(issueIds),
  );
  const people = (id: number): Account =>
    names.accounts.get(id) ?? { id, login: "ghost", type: "User" };
  const shapingOf = (repoId: number): Shaping | undefined => {
    const r = repoId === repo.id ? repo : names.repos.get(repoId);
    return r === undefined
      ? undefined
      : {
          origin: deps.origin,
          repo: { id: r.id, owner: r.owner, name: r.name },
          people,
        };
  };
  return {
    items: issues.flatMap((i) => {
      const s = shapingOf(i.repoId);
      return s === undefined ? [] : [issueShape(s, i)];
    }),
    next: page.next === null ? null : cursorOf("id", skip + span.limit),
  };
}

/**
 * `GET /repos/:owner/:repo/issues/:number/parent`: its parent; 404 when it has none. One in another
 * repository is read there as the reader, and is none unless that end lists this issue. 4 calls.
 */
export async function getParent(
  deps: Deps,
  owner: string,
  name: string,
  number: number,
) {
  const repo = await repoByName(deps.directory, owner, name);
  if (repo === undefined) throw notFound();
  const issue = await IssuesClient.get(collab(deps), repo.id, number);
  const away = issue.parentElsewhere;
  if (away === null)
    return shapedIssue(
      deps,
      repo,
      await IssuesClient.getParent(collab(deps), repo.id, number),
    );
  const none = () =>
    new HttpError({
      status: 404,
      type: "not-found",
      message: "#" + String(number) + " has no parent",
    });
  const parent = await readable(
    IssuesClient.subIssueOf(collab(deps), away.repoId, away.number, {
      repoId: repo.id,
      number,
    }),
  );
  if (parent === undefined) throw none();
  const names = await namesOf(deps, [away.repoId], issueIds(parent));
  const there = names.repos.get(away.repoId);
  if (there === undefined) throw none();
  return issueShape(
    {
      origin: deps.origin,
      repo: { id: there.id, owner: there.owner, name: there.name },
      people: (id: number): Account =>
        names.accounts.get(id) ?? { id, login: "ghost", type: "User" },
    },
    parent,
  );
}

/**
 * `POST /repos/:owner/:repo/issues/:number/sub_issues {sub_issue_id, replace_parent?}`: the parent
 * after. 3 calls; for a sub-issue in another repository, 4: the two repositories in one directory
 * batch, the sub-issue's end (which takes the parent or refuses), the parent's end (which adds it or
 * refuses, and then the sub-issue's end is undone: one call more), and the answer's names.
 */
export async function addSubIssue(
  deps: Deps,
  owner: string,
  name: string,
  number: number,
  b: Body,
) {
  const replaceParent = flag(b, "replace_parent") ?? false;
  const id = count(b, "sub_issue_id");
  if (id === undefined) throw invalid("sub_issue_id is required");
  const named = keyOfId("sub_issue_id", id);
  const found = await reposByNamesAndIds(
    deps.directory,
    [{ owner, name }],
    [named.repoId],
  );
  const repo = found.byName[0];
  if (repo === undefined) throw notFound();
  if (named.repoId === repo.id)
    return shapedIssue(
      deps,
      repo,
      await IssuesClient.addSubIssue(collab(deps), repo.id, number, {
        subIssue: named.number,
        replaceParent,
      }),
    );
  const there = found.byId.get(named.repoId);
  if (there === undefined || there.ownerId !== repo.ownerId)
    throw notLinkable("sub_issue_id");
  const parent = { repoId: repo.id, number };
  const { below } = await or404(
    IssuesClient.takeParentElsewhere(collab(deps), there.id, named.number, {
      parent,
      replaceParent,
    }),
    () => notLinkable("sub_issue_id"),
  );
  let after: Issues.Val;
  try {
    after = await IssuesClient.addSubIssueElsewhere(
      collab(deps),
      repo.id,
      number,
      {
        sub: named,
        below,
      },
    );
  } catch (error) {
    await IssuesClient.dropParentElsewhere(
      collab(deps),
      there.id,
      named.number,
      parent,
    ).catch(() => undefined);
    throw error;
  }
  return shapedIssue(deps, repo, after);
}

/**
 * `POST /repos/:owner/:repo/issues/import {path}` (githost's): the issue file at `path` made a
 * numbered issue, by a repository admin; the issue, and whether this call made it. 3 calls.
 */
export async function importIssue(
  deps: Deps,
  owner: string,
  name: string,
  b: Body,
) {
  const path = text(b, "path");
  if (path === undefined || path === "") throw invalid("path is required");
  const repo = await repoByName(deps.directory, owner, name);
  if (repo === undefined) throw notFound();
  const { issue, status } = await IssuesClient.importIssue(
    collab(deps),
    repo.id,
    path,
  );
  return { issue: await shapedIssue(deps, repo, issue), status };
}

/**
 * `DELETE /repos/:owner/:repo/issues/:number/sub_issue {sub_issue_id}`: the parent after. 3 calls. One
 * in another repository is dropped at the parent's end, which tells the sub-issue's.
 */
export async function removeSubIssue(
  deps: Deps,
  owner: string,
  name: string,
  number: number,
  b: Body,
) {
  const repo = await repoByName(deps.directory, owner, name);
  if (repo === undefined) throw notFound();
  const sub = subKeyIn(repo, b, "sub_issue_id");
  return shapedIssue(
    deps,
    repo,
    sub.repoId === null
      ? await IssuesClient.removeSubIssue(
          collab(deps),
          repo.id,
          number,
          sub.number,
        )
      : await IssuesClient.removeSubIssueElsewhere(
          collab(deps),
          repo.id,
          number,
          {
            repoId: sub.repoId,
            number: sub.number,
          },
        ),
  );
}

/**
 * `PATCH /repos/:owner/:repo/issues/:number/sub_issues/priority {sub_issue_id, after_id | before_id}`:
 * the parent after. Any of them may be in another repository. 3 calls.
 */
export async function reprioritizeSubIssue(
  deps: Deps,
  owner: string,
  name: string,
  number: number,
  b: Body,
) {
  const afterId = count(b, "after_id");
  const beforeId = count(b, "before_id");
  if ((afterId === undefined) === (beforeId === undefined))
    throw invalid("give one of after_id and before_id");
  const repo = await repoByName(deps.directory, owner, name);
  if (repo === undefined) throw notFound();
  return shapedIssue(
    deps,
    repo,
    await IssuesClient.moveSubIssue(collab(deps), repo.id, number, {
      subIssue: subKeyIn(repo, b, "sub_issue_id"),
      after: afterId === undefined ? undefined : subKeyIn(repo, b, "after_id"),
      before:
        beforeId === undefined ? undefined : subKeyIn(repo, b, "before_id"),
    }),
  );
}

// ---- dependencies ----

/** A blocker named in a write that the caller can't link: unreadable, or another owner's private one. */
const notBlocker = (key: string) =>
  invalid(
    key +
      " names no issue you can read in a public repository or one of this owner",
  );

/**
 * `GET /repos/:owner/:repo/issues/:number/dependencies/blocked_by` and `…/blocking`: the issues that
 * block it, or that it blocks, the latest linked first; on the first page, those in other repositories
 * after them, each read as the reader (MAX_OTHER_REPOS of them), so one they can't open isn't there.
 * The issue's counts still hold it: "Blocked" is one fact for every reader. 3 calls, and one for each
 * other repository.
 */
export async function listDependencies(
  deps: Deps,
  owner: string,
  name: string,
  number: number,
  side: "blocked_by" | "blocking",
  q: PageQuery,
): Promise<Page<ReturnType<typeof issueShape>>> {
  const span = spanOf({ ...q, cursor: undefined });
  const skip = q.cursor === undefined ? span.skip : idKeyOf(q);
  const repo = await repoByName(deps.directory, owner, name);
  if (repo === undefined) throw notFound();
  const page = await IssuesClient.listDependencies(
    collab(deps),
    repo.id,
    number,
    side,
    { limit: span.limit, skip },
  );
  const away = new Map<number, number[]>();
  for (const k of page.elsewhere)
    away.set(k.repoId, [...(away.get(k.repoId) ?? []), k.number]);
  const opened = await Promise.all(
    [...away].slice(0, MAX_OTHER_REPOS).map(async ([repoId, numbers]) => {
      const list = await readable(
        IssuesClient.list(collab(deps), repoId, {
          numbers,
          state: "all",
          limit: numbers.length,
        }),
      );
      return list?.items ?? [];
    }),
  );
  const elsewhere = new Map(
    opened
      .flat()
      .map((i): [string, Issues.Val] => [
        String(i.repoId) + "#" + String(i.number),
        i,
      ]),
  );
  const issues = [
    ...page.items,
    ...page.elsewhere.flatMap((k) => {
      const i = elsewhere.get(String(k.repoId) + "#" + String(k.number));
      return i === undefined ? [] : [i];
    }),
  ];
  const names = await namesOf(
    deps,
    [...new Set(issues.map((i) => i.repoId))].filter((id) => id !== repo.id),
    issues.flatMap(issueIds),
  );
  const people = (id: number): Account =>
    names.accounts.get(id) ?? { id, login: "ghost", type: "User" };
  const shapingOf = (repoId: number): Shaping | undefined => {
    const r = repoId === repo.id ? repo : names.repos.get(repoId);
    return r === undefined
      ? undefined
      : {
          origin: deps.origin,
          repo: { id: r.id, owner: r.owner, name: r.name },
          people,
        };
  };
  return {
    items: issues.flatMap((i) => {
      const s = shapingOf(i.repoId);
      return s === undefined ? [] : [issueShape(s, i)];
    }),
    next: page.next === null ? null : cursorOf("id", skip + span.limit),
  };
}

/**
 * `POST /repos/:owner/:repo/issues/:number/dependencies/blocked_by {issue_id}`: the blocked issue
 * after. `issue_id` is the blocker's `id`, as for sub-issues. One in another repository of this owner,
 * or in another owner's public one, is written at both ends (IssuesClient.addBlockedByElsewhere),
 * each needing triage there; one the caller can't read, or another owner's private one, is the same
 * 422. 5 calls.
 */
export async function addBlockedBy(
  deps: Deps,
  owner: string,
  name: string,
  number: number,
  b: Body,
) {
  const id = count(b, "issue_id");
  if (id === undefined) throw invalid("issue_id is required");
  const named = keyOfId("issue_id", id);
  const found = await reposByNamesAndIds(
    deps.directory,
    [{ owner, name }],
    [named.repoId],
  );
  const repo = found.byName[0];
  if (repo === undefined) throw notFound();
  if (named.repoId === repo.id)
    return shapedIssue(
      deps,
      repo,
      await IssuesClient.addBlockedBy(
        collab(deps),
        repo.id,
        number,
        named.number,
      ),
    );
  const there = found.byId.get(named.repoId);
  if (there === undefined) throw notBlocker("issue_id");
  return shapedIssue(
    deps,
    repo,
    await or404(
      IssuesClient.addBlockedByElsewhere(
        collab(deps),
        { repoId: repo.id, number },
        named,
        there.ownerId !== repo.ownerId,
      ),
      () => notBlocker("issue_id"),
    ),
  );
}

/**
 * `DELETE …/issues/:number/dependencies/blocked_by/:issue_id`: the issue after. 3 calls. One in another
 * repository is dropped at this end, which tells the blocker's.
 */
export async function removeBlockedBy(
  deps: Deps,
  owner: string,
  name: string,
  number: number,
  id: number,
) {
  const repo = await repoByName(deps.directory, owner, name);
  if (repo === undefined) throw notFound();
  const by = keyOfId("issue_id", id);
  return shapedIssue(
    deps,
    repo,
    by.repoId === repo.id
      ? await IssuesClient.removeBlockedBy(
          collab(deps),
          repo.id,
          number,
          by.number,
        )
      : await IssuesClient.dropDependencyElsewhere(
          collab(deps),
          repo.id,
          number,
          "blocked_by",
          by,
        ),
  );
}

const LOCK_REASONS = ["off-topic", "too heated", "resolved", "spam"] as const;

/** `PUT /repos/:owner/:repo/issues/:number/lock {lock_reason?}` and `DELETE …/lock`. 2 calls. */
export async function lockIssue(
  deps: Deps,
  owner: string,
  name: string,
  number: number,
  locked: boolean,
  b: Body,
): Promise<void> {
  const reason = locked ? oneOf(b, "lock_reason", LOCK_REASONS) : undefined;
  const repo = await repoByName(deps.directory, owner, name);
  if (repo === undefined) throw notFound();
  await IssuesClient.lock(collab(deps), repo.id, number, { locked, reason });
}

/** The retired agent whose work an event handed on, if it was one. */
function handedFromOf(
  d: Issues.EventVal["data"],
): Issues.HandedFrom | undefined {
  return "handedFrom" in d ? d.handedFrom : undefined;
}

/** The ids an event names: its actor, whom it assigned or asked to review, and whose work it handed on. */
function eventIds(e: Issues.EventVal): number[] {
  const d = e.data;
  const handed = handedFromOf(d);
  return [
    ...actorIds(e.actor),
    ...(handed === undefined ? [] : [handed.accountId]),
    ...(d.event === "assigned" || d.event === "unassigned" ? [d.assignee] : []),
    ...((d.event === "review_requested" ||
      d.event === "review_request_removed") &&
    d.reviewer !== null
      ? [d.reviewer]
      : []),
  ];
}

/**
 * What mentioned an issue, in its own repository, as GitHub's `source` names it: as it is now. Its
 * title and state are null where the caller's token doesn't read its kind (the Repo withholds them). One
 * in another repository isn't here: whether the caller reads that repository isn't known.
 */
function sourceShape(s: Shaping, source: Issues.Source) {
  const { number } = source;
  const api = repoApiUrl(s.origin, s.repo);
  return {
    type: "issue",
    issue: {
      number,
      title: source.title,
      state: source.state,
      closed_at: source.closedAt === null ? null : iso(source.closedAt),
      url: `${api}/issues/${number}`,
      html_url: `${s.origin}/${s.repo.owner}/${s.repo.name}/${source.isPull === true ? "pull" : "issues"}/${number}`,
      ...(source.isPull === true
        ? {
            pull_request: {
              url: `${api}/pulls/${number}`,
              merged_at: source.mergedAt === null ? null : iso(source.mergedAt),
            },
          }
        : {}),
    },
  };
}

/** Another repository a page's links name, as the reader may see it. */
type Elsewhere = ReadonlyMap<
  number,
  { readonly id: number; readonly owner: string; readonly name: string }
>;

/**
 * The other repositories a page of events names (links across repositories), as far as the reader
 * can open them: at most MAX_OTHER_REPOS, each read as the reader (1 each), and their names (1). One
 * past those, or that the reader can't open, is absent, and its event names nothing there.
 */
async function linkedElsewhere(
  deps: Deps,
  repo: DirectoryRepo,
  events: readonly Issues.EventVal[],
): Promise<Elsewhere> {
  const ids = [
    ...new Set(
      events.flatMap((e) =>
        "repoId" in e.data &&
        e.data.repoId !== undefined &&
        e.data.repoId !== repo.id
          ? [e.data.repoId]
          : [],
      ),
    ),
  ].slice(0, MAX_OTHER_REPOS);
  if (ids.length === 0) return new Map();
  const open = await Promise.all(
    ids.map(async (id) =>
      (await readable(deps.repo.get({ repoId: id }))) === undefined ? [] : [id],
    ),
  );
  const names = await namesOf(deps, open.flat(), []);
  return new Map(
    [...names.repos].map(([id, r]) => [
      id,
      { id, owner: r.owner, name: r.name },
    ]),
  );
}

/** An issue event as GitHub's issue events and timeline give it. */
function eventShape(
  s: Shaping,
  number: number,
  e: Issues.EventVal,
  elsewhere: Elsewhere = new Map(),
) {
  const api = repoApiUrl(s.origin, s.repo);
  /** The other issue of a link: here, elsewhere where the reader can open it, else null. */
  const other = (n: number, repoId: number | undefined) => {
    if (repoId === undefined || repoId === s.repo.id)
      return { number: n, url: `${api}/issues/${n}` };
    const r = elsewhere.get(repoId);
    return r === undefined
      ? null
      : {
          number: n,
          url: `${repoApiUrl(s.origin, r)}/issues/${n}`,
          repository: r.owner + "/" + r.name,
        };
  };
  const d = e.data;
  const handed = handedFromOf(d);
  const commit =
    d.event === "closed"
      ? d.commitOid
      : d.event === "referenced" || d.event === "merged"
        ? d.commitOid
        : d.event === "head_ref_force_pushed" || d.event === "head_ref_pushed"
          ? d.after
          : null;
  return {
    id: e.eventId,
    node_id: btoa("IE_" + String(e.eventId)),
    url: `${api}/issues/events/${e.eventId}`,
    issue_url: `${api}/issues/${number}`,
    actor: e.actor === null ? null : actor(s, e.actor),
    event: d.event,
    commit_id: commit,
    commit_url: commit === null ? null : `${api}/commits/${commit}`,
    created_at: iso(e.at),
    ...(d.event === "labeled" || d.event === "unlabeled"
      ? { label: { name: d.label.name, color: d.label.color } }
      : {}),
    ...(d.event === "assigned" || d.event === "unassigned"
      ? { assignee: actor(s, { accountId: d.assignee, ownerId: null }) }
      : {}),
    ...((d.event === "review_requested" ||
      d.event === "review_request_removed") &&
    d.reviewer !== null
      ? {
          requested_reviewer: actor(s, {
            accountId: d.reviewer,
            ownerId: null,
          }),
        }
      : {}),
    // Ours: a hand-back's events name the retired agent whose work it was (docs/api/accounts.md).
    ...(handed === undefined ? {} : { handed_from: actor(s, handed) }),
    ...(d.event === "milestoned" || d.event === "demilestoned"
      ? { milestone: { title: d.milestone.title } }
      : {}),
    ...(d.event === "renamed" ? { rename: { from: d.from, to: d.to } } : {}),
    ...(d.event === "issue_type_added" ||
    d.event === "issue_type_changed" ||
    d.event === "issue_type_removed"
      ? {
          issue_type: d.typeName === null ? null : { name: d.typeName },
          prev_issue_type: d.fromName === null ? null : { name: d.fromName },
        }
      : {}),
    // GitHub's REST documents no fields for these: ours, the other issue's number.
    // One in another repository is named only where the reader can open it (access-set).
    ...(d.event === "blocked_by_added" || d.event === "blocked_by_removed"
      ? { blocking_issue: other(d.issue, d.repoId) }
      : {}),
    ...(d.event === "blocking_added" || d.event === "blocking_removed"
      ? { blocked_issue: other(d.issue, d.repoId) }
      : {}),
    ...(d.event === "locked" ? { lock_reason: d.lockReason } : {}),
    ...(d.event === "closed"
      ? {
          state_reason: d.stateReason,
          // Ours: the pull request whose merge closed it.
          ...(d.pull === null
            ? {}
            : {
                pull_request: {
                  number: d.pull,
                  url: `${api}/pulls/${d.pull}`,
                },
              }),
        }
      : {}),
    ...(d.event === "cross-referenced" && e.source?.repoId === s.repo.id
      ? { source: sourceShape(s, e.source) }
      : {}),
    // Ours: why it left the merge queue (GitHub's reason, in GraphQL only), and why a push hook
    // refused its auto-merge.
    ...(d.event === "removed_from_merge_queue"
      ? { reason: d.code, detail: d.detail }
      : {}),
    ...(d.event === "auto_merge_refused" ? { reason: d.reason } : {}),
    // Ours: which review thread was resolved or reopened (its first comment's id).
    ...(d.event === "review_thread_resolved" ||
    d.event === "review_thread_unresolved"
      ? { thread_id: d.threadId }
      : {}),
    // Ours: a commit closes it by its words, and the path rule held it open (issues-closing.ts).
    ...(d.event === "referenced" && d.heldOpen !== undefined
      ? { held_open: d.heldOpen }
      : {}),
    // Ours: a merge past its base's rule, what it skipped and the required checks that hadn't passed.
    ...(d.event === "merged" && d.bypass !== undefined
      ? { bypass: d.bypass }
      : {}),
  };
}

/**
 * `GET /repos/:owner/:repo/issues/:number/events`: a page of its events, oldest first. 3 calls, and
 * for links across repositories one for each of at most 4 the reader may open and one for their names;
 * one past 4, or that they can't open, is named as null.
 */
export async function listEvents(
  deps: Deps,
  owner: string,
  name: string,
  number: number,
  q: PageQuery,
): Promise<Page<ReturnType<typeof eventShape>>> {
  const { limit, skip } = spanOf(q);
  const cursor = keyOf(q, "pulls");
  const repo = await repoByName(deps.directory, owner, name);
  if (repo === undefined) throw notFound();
  const page = await IssuesClient.listEvents(collab(deps), repo.id, number, {
    cursor,
    limit,
    skip,
  });
  const [s, elsewhere] = await Promise.all([
    shaping(deps, repo, page.items.flatMap(eventIds)),
    linkedElsewhere(deps, repo, page.items),
  ]);
  return {
    items: page.items.map((e) => eventShape(s, number, e, elsewhere)),
    next: page.next === null ? null : cursorOf("pulls", page.next),
  };
}

/**
 * `GET /repos/:owner/:repo/issues/:number/timeline`: a page of its comments (`commented`, the
 * author as `actor`) and events, in time order. 3 calls, and up to 5 for links across repositories
 * (as listEvents).
 */
export async function listTimeline(
  deps: Deps,
  owner: string,
  name: string,
  number: number,
  q: PageQuery,
): Promise<Page<Record<string, unknown>>> {
  const limit = limitOf(q);
  const cursor = keyOf(q, "pulls");
  const repo = await repoByName(deps.directory, owner, name);
  if (repo === undefined) throw notFound();
  const page = await IssuesClient.listTimeline(collab(deps), repo.id, number, {
    cursor,
    limit,
  });
  const [s, elsewhere] = await Promise.all([
    shaping(
      deps,
      repo,
      page.items.flatMap((i) =>
        i.kind === "comment" ? commentIds(i.comment) : eventIds(i.event),
      ),
    ),
    linkedElsewhere(
      deps,
      repo,
      page.items.flatMap((i) => (i.kind === "event" ? [i.event] : [])),
    ),
  ]);
  return {
    items: page.items.map((i): Record<string, unknown> => {
      if (i.kind === "event") return eventShape(s, number, i.event, elsewhere);
      const c = commentShape(s, i.comment);
      return { ...c, event: "commented", actor: c.user };
    }),
    next: page.next === null ? null : cursorOf("pulls", page.next),
  };
}

/** `GET /repos/:owner/:repo/labels`: a page of the repository's labels, by name. 2 calls. */
export async function listLabels(
  deps: Deps,
  owner: string,
  name: string,
  q: PageQuery,
): Promise<Page<ReturnType<typeof labelShape>>> {
  const { limit, skip } = spanOf(q);
  const cursor = keyOf(q, "name");
  const repo = await repoByName(deps.directory, owner, name);
  if (repo === undefined) throw notFound();
  const page = await IssuesClient.listLabels(collab(deps), repo.id, {
    cursor,
    limit,
    skip,
  });
  const s = labelShaping(deps, repo);
  return {
    items: page.items.map((l) => labelShape(s, l)),
    next: page.next === null ? null : cursorOf("name", page.next),
  };
}

/** `GET /repos/:owner/:repo/labels/:name`. 2 calls. */
export async function getLabel(
  deps: Deps,
  owner: string,
  name: string,
  label: string,
) {
  const repo = await repoByName(deps.directory, owner, name);
  if (repo === undefined) throw notFound();
  return labelShape(
    labelShaping(deps, repo),
    await IssuesClient.getLabel(collab(deps), repo.id, label),
  );
}

/** `PATCH /repos/:owner/:repo/labels/:name {new_name?, color?, description?}`: triage. 2 calls. */
export async function editLabel(
  deps: Deps,
  owner: string,
  name: string,
  label: string,
  b: Body,
) {
  const newName = text(b, "new_name");
  if (newName === "") throw invalid("new_name can't be empty");
  const repo = await repoByName(deps.directory, owner, name);
  if (repo === undefined) throw notFound();
  // PUT /labels/:name makes one that isn't there; PATCH edits only one that is.
  await IssuesClient.getLabel(collab(deps), repo.id, label);
  const saved = await IssuesClient.saveLabel(collab(deps), repo.id, {
    name: label,
    newName,
    color: text(b, "color")?.replace(/^#/, ""),
    description: b["description"] === null ? null : text(b, "description"),
  });
  return labelShape(labelShaping(deps, repo), saved);
}

/** `DELETE /repos/:owner/:repo/labels/:name`: triage. 2 calls. */
export async function deleteLabel(
  deps: Deps,
  owner: string,
  name: string,
  label: string,
): Promise<void> {
  const repo = await repoByName(deps.directory, owner, name);
  if (repo === undefined) throw notFound();
  await IssuesClient.deleteLabel(collab(deps), repo.id, label);
}

/** `GET /repos/:owner/:repo/milestones?state=`: a page of milestones. 3 calls. */
export async function listMilestones(
  deps: Deps,
  owner: string,
  name: string,
  state: string | null,
  q: PageQuery,
): Promise<Page<ReturnType<typeof milestoneShape>>> {
  const { limit, skip } = spanOf(q);
  const cursor = keyOf(q, "pulls");
  const which = among("state", state, LIST_STATES) ?? "open";
  const repo = await repoByName(deps.directory, owner, name);
  if (repo === undefined) throw notFound();
  const page = await IssuesClient.listMilestones(collab(deps), repo.id, which, {
    cursor,
    limit,
    skip,
  });
  const s = await shaping(
    deps,
    repo,
    page.items.flatMap((m) => actorIds(m.creator)),
  );
  return {
    items: page.items.map((m) => milestoneShape(s, m)),
    next: page.next === null ? null : cursorOf("pulls", page.next),
  };
}

/** `GET /repos/:owner/:repo/milestones/:number`. 3 calls. */
export async function getMilestone(
  deps: Deps,
  owner: string,
  name: string,
  number: number,
) {
  const repo = await repoByName(deps.directory, owner, name);
  if (repo === undefined) throw notFound();
  const m = await IssuesClient.getMilestone(collab(deps), repo.id, number);
  return milestoneShape(await shaping(deps, repo, actorIds(m.creator)), m);
}

/** `PATCH /repos/:owner/:repo/milestones/:number {title?, state?, description?, due_on?}`. 3 calls. */
export async function editMilestone(
  deps: Deps,
  owner: string,
  name: string,
  number: number,
  b: Body,
) {
  const title = text(b, "title");
  if (title === "") throw invalid("title can't be empty");
  const due = b["due_on"] === null ? null : text(b, "due_on");
  const dueOn = due === undefined || due === null ? due : Date.parse(due);
  if (typeof dueOn === "number" && Number.isNaN(dueOn))
    throw invalid("due_on must be an ISO 8601 time");
  const repo = await repoByName(deps.directory, owner, name);
  if (repo === undefined) throw notFound();
  const m = await IssuesClient.saveMilestone(collab(deps), repo.id, {
    number,
    title,
    description: b["description"] === null ? null : text(b, "description"),
    dueOn,
    state: oneOf(b, "state", STATES),
  });
  return milestoneShape(await shaping(deps, repo, actorIds(m.creator)), m);
}

/** `DELETE /repos/:owner/:repo/milestones/:number`. 2 calls. */
export async function deleteMilestone(
  deps: Deps,
  owner: string,
  name: string,
  number: number,
): Promise<void> {
  const repo = await repoByName(deps.directory, owner, name);
  if (repo === undefined) throw notFound();
  await IssuesClient.deleteMilestone(collab(deps), repo.id, number);
}
