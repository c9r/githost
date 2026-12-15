// Issues (docs/api/v3.md): an issue, its comments and reactions, and the repository's labels and
// milestones, as GitHub's REST answers them. The Repo object does each write on the caller's seal
// and decides who may (its not-found covers a repository the caller can't read); rest turns
// GitHub's bodies into Repo's (logins into account ids, in the same directory batch as the
// repository) and shapes the answers with the names in one more.
//
// Each write: the repository and the logins it names (1), the Repo object (1), the answer's names
// (1).

import {
  repoAndLogins,
  repoByName,
  type DirectoryRepo,
} from "@githost/directory/read";
import {
  commentShape,
  issueShape,
  labelShape,
  milestoneShape,
  REACTIONS,
  type Reaction,
} from "@githost/github-shapes/issues";
import type { Shaping } from "@githost/github-shapes/people";
import { simpleUser, type Account } from "@githost/github-shapes/users";
import { iso } from "@githost/github-shapes/time";
import { HttpError } from "@githost/lib/http-error";
import * as IssuesClient from "@githost/repo/issues-client";
import type * as Issues from "@githost/repo/issues";
import type { Deps } from "./deps.ts";
import { namesOf, notFound } from "./names.ts";

/** Each function's subrequests at most: directory queries and Domain calls together. */
export const BOUNDS = {
  createIssue: 3,
  getIssue: 3,
  editIssue: 3,
  createComment: 3,
  createReaction: 3,
  createLabel: 2,
  createMilestone: 3,
} as const;

/** A GitHub request body: a JSON object, its fields unchecked. */
export type Body = Readonly<Record<string, unknown>>;

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "validation", message });

function text(b: Body, key: string): string | undefined {
  const v = b[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string") throw invalid(key + " must be a string");
  return v;
}

function texts(b: Body, key: string): string[] | undefined {
  const v = b[key];
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v)) throw invalid(key + " must be a list");
  return v.map((x: unknown) => {
    // GitHub takes a label as its name or as an object with one.
    if (typeof x === "string") return x;
    if (
      typeof x === "object" &&
      x !== null &&
      "name" in x &&
      typeof x.name === "string"
    )
      return x.name;
    throw invalid(key + " must be a list of names");
  });
}

/** `milestone`: a number, or null to clear; undefined when absent. */
function milestoneOf(b: Body): number | null | undefined {
  const v = b["milestone"];
  if (v === undefined) return undefined;
  if (v === null) return null;
  if (typeof v === "number" && Number.isSafeInteger(v) && v > 0) return v;
  throw invalid("milestone must be a number or null");
}

/** The assignees a body names, GitHub's `assignees` or its older single `assignee`. */
function assigneeLogins(b: Body): string[] | undefined {
  const list = texts(b, "assignees");
  const one = text(b, "assignee");
  if (list === undefined && one === undefined) return undefined;
  return [...(list ?? []), ...(one === undefined ? [] : [one])];
}

/**
 * The repository and the account ids of `logins` (people, organizations, owned agents as
 * `owner/name`), in one directory batch. 404 for no repository; 422 for a login nobody has.
 */
async function writeNames(
  deps: Deps,
  owner: string,
  name: string,
  logins: readonly string[],
): Promise<{
  readonly repo: DirectoryRepo;
  readonly ids: Map<string, number>;
}> {
  const found = await repoAndLogins(deps.directory, owner, name, logins);
  if (found.repo === undefined) throw notFound();
  const ids = new Map<string, number>();
  for (const l of logins) {
    const k = l.toLowerCase();
    const id = found.accounts.get(k)?.id ?? found.agents.get(k)?.id;
    if (id === undefined) throw invalid("no such account: " + l);
    ids.set(k, id);
  }
  return { repo: found.repo, ids };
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

const collab = (deps: Deps) => deps.collab;

/**
 * `POST /repos/:owner/:repo/issues {title, body?, labels?, assignees?, milestone?}`: an issue,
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
  const { repo, ids } = await writeNames(deps, owner, name, assignees ?? []);
  const issue = await IssuesClient.open(collab(deps), repo.id, {
    title,
    body: text(b, "body"),
    labels: texts(b, "labels"),
    assignees: idsOf(assignees, ids),
    milestone: milestoneOf(b),
  });
  return issueShape(await shaping(deps, repo, issueIds(issue)), issue);
}

/** `GET /repos/:owner/:repo/issues/:number`. 3 calls. */
export async function getIssue(
  deps: Deps,
  owner: string,
  name: string,
  number: number,
) {
  const repo = await repoByName(deps.directory, owner, name);
  if (repo === undefined) throw notFound();
  const issue = await IssuesClient.get(collab(deps), repo.id, number);
  return issueShape(await shaping(deps, repo, issueIds(issue)), issue);
}

const STATES = ["open", "closed"] as const;
const REASONS = ["completed", "not_planned", "reopened", "duplicate"] as const;

function oneOf<T extends string>(
  b: Body,
  key: string,
  values: readonly T[],
): T | undefined {
  const v = text(b, key);
  if (v === undefined) return undefined;
  const found = values.find((x) => x === v);
  if (found === undefined)
    throw invalid(key + " must be one of " + values.join(", "));
  return found;
}

/**
 * `PATCH /repos/:owner/:repo/issues/:number {title?, body?, state?, state_reason?, labels?,
 * assignees?, milestone?}`. 3 calls.
 */
export async function editIssue(
  deps: Deps,
  owner: string,
  name: string,
  number: number,
  b: Body,
) {
  const assignees = assigneeLogins(b);
  const { repo, ids } = await writeNames(deps, owner, name, assignees ?? []);
  const issue = await IssuesClient.edit(collab(deps), repo.id, number, {
    title: text(b, "title"),
    body: text(b, "body"),
    state: oneOf(b, "state", STATES),
    stateReason:
      b["state_reason"] === null ? null : oneOf(b, "state_reason", REASONS),
    labels: texts(b, "labels"),
    assignees: idsOf(assignees, ids),
    milestone: milestoneOf(b),
  });
  return issueShape(await shaping(deps, repo, issueIds(issue)), issue);
}

/** `POST /repos/:owner/:repo/issues/:number/comments {body}`. 3 calls. */
export async function createComment(
  deps: Deps,
  owner: string,
  name: string,
  number: number,
  b: Body,
) {
  const body = text(b, "body");
  if (body === undefined || body === "") throw invalid("body is required");
  const repo = await repoByName(deps.directory, owner, name);
  if (repo === undefined) throw notFound();
  const comment = await IssuesClient.commentOn(collab(deps), repo.id, number, {
    body,
  });
  return commentShape(
    await shaping(deps, repo, actorIds(comment.author)),
    comment,
  );
}

/**
 * `POST /repos/:owner/:repo/issues/:number/reactions` and
 * `POST /repos/:owner/:repo/issues/comments/:id/reactions {content}`: the caller's reaction.
 * 3 calls.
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
  return {
    // Repo keys a reaction by its subject, person and content; GitHub wants a number.
    id: r.at,
    user: simpleUser(s.origin, s.people(r.account)),
    content: r.content,
    created_at: iso(r.at),
  };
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
