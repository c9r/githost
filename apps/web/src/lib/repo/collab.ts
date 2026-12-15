// The collaboration pages' reads on repo's collab clients (issues, pulls), as the pages render them:
// repo's values carry people as account ids, so a page names everyone it shows in one directory
// batch (namedByIds), then maps repo's values onto the page types it already draws (lib/collab.ts
// Pull, Label, Milestone; lib/conversations-model.ts Subject). What repo doesn't answer yet is a
// gap (lib/gaps.ts), rendered absent.
//
// Every call here is one subrequest, spent on the page's budget as it's made, and carries the
// viewer's seal through services.withSeal.

import {
  accountsByLoginsQuery,
  agentsByLoginsQuery,
  batch,
  namedByIds,
  type Named,
} from "@githost/directory/read";
import type * as Issues from "@githost/repo/issues";
import type { CollabAccess } from "@githost/repo/issues-client";
import type * as Pulls from "@githost/repo/pulls";
import type * as Repo from "@githost/repo/repo";
import type { Label, Milestone, Pull, User, WaitingOn } from "../collab";
import type { Subject } from "../conversations-model";
import { gap } from "../gaps";
import type { Services } from "../services/request";

/**
 * `call` against repo with the viewer's seal, counted as `what` on the page's budget. A grant
 * refusal re-makes it with a fresh seal (services.withSeal), counted again.
 */
export async function onRepo<T>(
  s: Services,
  what: string,
  call: (access: CollabAccess) => Promise<T>,
): Promise<T> {
  const e = await s.env();
  return s.withSeal((on) => {
    s.budget.spend(what);
    return call({ RepoDomain: e.RepoDomain, token: on ?? undefined });
  });
}

/** Who an account id is, as the pages name people. */
export type People = (id: number) => User;

/** The people `ids` name, from one directory batch (none for none). */
export async function people(
  s: Services,
  ids: readonly number[],
): Promise<People> {
  const named: Named =
    ids.length === 0
      ? { accounts: new Map(), agents: new Map() }
      : await (async () => {
          s.budget.spend("directory people by id");
          return namedByIds(await s.directory(), ids);
        })();
  return (id) => userOf(named, id);
}

/**
 * An account id as a User. An owned agent is a Bot named `owner/name`, with its owner; an id the
 * directory doesn't know (deleted since) reads as its number.
 */
export function userOf(named: Named, id: number): User {
  const a = named.accounts.get(id);
  if (a !== undefined) return { login: a.login, type: a.type };
  const g = named.agents.get(id);
  if (g !== undefined)
    return {
      login: g.login,
      type: "Bot",
      agent_owner: { login: g.owner, type: g.ownerType },
    };
  return { login: String(id), type: "User" };
}

const iso = (ms: number): string => new Date(ms).toISOString();
const isoOrNull = (ms: number | null): string | null =>
  ms === null ? null : iso(ms);

export function labelOf(l: Issues.LabelVal): Label {
  return {
    id: l.labelId,
    name: l.name,
    color: l.color,
    description: l.description,
  };
}

export function milestoneOf(m: Issues.MilestoneVal): Milestone {
  return {
    number: m.number,
    title: m.title,
    description: m.description,
    state: m.state,
    open_issues: m.openIssues,
    closed_issues: m.closedIssues,
    due_on: isoOrNull(m.dueOn),
  };
}

/** The ids a pull names, for its page's one directory batch. */
export function pullIds(p: Pulls.Stored): number[] {
  return [
    p.issue.author.accountId,
    ...p.issue.assignees,
    ...p.requestedReviewers,
    ...p.waitingOn.accounts,
    ...(p.merged === null ? [] : [p.merged.by.accountId]),
  ];
}

/** The ids an issue names. */
export function issueIds(i: Issues.Val): number[] {
  return [i.author.accountId, ...i.assignees];
}

function waitingOf(w: Pulls.Stored["waitingOn"], who: People): WaitingOn {
  return { kind: w.kind, logins: w.accounts.map((id) => who(id).login) };
}

/** The gateway's review state, from repo's reviews and the pull's state. */
function reviewStateOf(p: Pulls.Stored): Pull["review_state"] {
  if (p.merged !== null) return "merged";
  if (p.issue.state === "closed") return "closed";
  if (p.reviewState === "approved") return "approved";
  if (p.reviewState === "changes_requested") return "rejected";
  return "open";
}

function mergeableStateOf(p: Pulls.Stored): Pull["mergeable_state"] {
  if (p.draft) return "draft";
  if (p.mergeable === "conflicting") return "dirty";
  if (p.mergeable === "clean") return "clean";
  return "unknown";
}

/** A pull as the pages draw it (lib/collab.ts Pull). */
export function pullOf(p: Pulls.Stored, who: People): Pull {
  const i = p.issue;
  return {
    number: p.number,
    state: i.state,
    title: i.title,
    body: i.body,
    user: who(i.author.accountId),
    labels: i.labels.map(labelOf),
    milestone: i.milestone === null ? null : milestoneOf(i.milestone),
    assignees: i.assignees.map(who),
    requested_reviewers: p.requestedReviewers.map(who),
    head: { ref: p.head.ref.replace(/^refs\/heads\//, ""), sha: p.head.oid },
    base: { ref: p.base.ref.replace(/^refs\/heads\//, ""), sha: p.base.oid },
    draft: p.draft,
    merged: p.merged !== null,
    mergeable:
      p.mergeable === "unknown" ? null : p.mergeable === "clean",
    mergeable_state: mergeableStateOf(p),
    checks: gap("commit-checks", null),
    merged_at: p.merged === null ? null : iso(p.merged.at),
    merged_by: p.merged === null ? null : who(p.merged.by.accountId),
    merge_commit_sha: p.merged?.oid ?? null,
    comments: i.comments,
    review_comments: p.reviewComments,
    commits: p.commits,
    additions: p.additions,
    deletions: p.deletions,
    changed_files: p.changedFiles,
    created_at: iso(i.createdAt),
    updated_at: iso(i.updatedAt),
    closed_at: isoOrNull(i.closedAt),
    locked: i.locked,
    review_state: reviewStateOf(p),
    revision: gap("pull-revision", 1),
    source: "",
    topic: null,
    merge_method: p.merged?.method ?? null,
    conflicts: null,
    waiting_on: waitingOf(p.waitingOn, who),
    merge_queue_entry: gap("pull-queue", null),
  };
}

/** A database issue as a row of the Issues list (the gateway's conversations subject). */
export function subjectOf(i: Issues.Val, who: People): Subject {
  const author = who(i.author.accountId);
  return {
    id: `issue:${i.number}`,
    kind: "issue",
    diverged: false,
    title: i.title,
    state: i.state,
    column: null,
    rank: null,
    assignees: i.assignees.map((id) => who(id).login),
    labels: i.labels.map((l) => l.name),
    author: {
      login: author.login,
      name: author.login,
      kind: author.type === "Bot" ? "agent" : "user",
      pushed_by: null,
    },
    created: iso(i.createdAt),
    updated: iso(i.updatedAt),
    comments: i.comments,
    due: null,
    past_due: false,
    path: null,
    project: null,
    branch: null,
    number: i.number,
  };
}

/**
 * Account ids by login (an owned agent's by `owner/name`), lowercased, for a list's author and
 * assignee filters: one directory batch, none for none. A login no one has is left out.
 */
export async function accountIds(
  s: Services,
  logins: readonly string[],
): Promise<Map<string, Repo.AccountId>> {
  if (logins.length === 0) return new Map();
  s.budget.spend("directory accounts by login");
  const [accounts, agents] = await batch(await s.directory(), [
    accountsByLoginsQuery(logins),
    agentsByLoginsQuery(logins),
  ] as const);
  return new Map([
    ...accounts.map((a): [string, number] => [a.asked, a.id]),
    ...agents.map((g): [string, number] => [g.asked, g.id]),
  ]);
}
