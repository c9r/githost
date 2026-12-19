// The collaboration pages' reads on repo's collab clients (issues, pulls), as the pages render them:
// repo's values carry people as account ids, so a page names everyone it shows in one directory
// batch (people()), then maps repo's values onto the page types it already draws (lib/collab.ts
// Pull, Label, Milestone; lib/conversations-model.ts Subject). What repo doesn't answer yet is a
// gap (lib/gaps.ts), rendered absent.
//
// Every call here is one subrequest, spent on the page's budget as it's made, and carries the
// viewer's seal through services.withSeal.

import {
  MAX_LOOKUP,
  accountsByIdsQuery,
  accountsByLoginsQuery,
  agentsByIdsQuery,
  agentsByLoginsQuery,
  batch,
  builtinBot,
  isAgentId,
} from "@githost/directory/read";
import { bodiesHtml, candidates } from "@githost/rest/bodies";
import { NOBODY } from "@githost/repo/issues";
import type * as Issues from "@githost/repo/issues";
import * as IssuesClient from "@githost/repo/issues-client";
import * as PullsClient from "@githost/repo/pulls-client";
import * as ReadsClient from "@githost/repo/reads";
import * as Pulls from "@githost/repo/pulls";
import type * as Merge from "@githost/repo/merge";
import type * as MergeQueue from "@githost/repo/merge-queue";
import type * as Overlaps from "@githost/repo/overlaps";
import type * as Decisions from "@githost/repo/decisions";
import type * as Repo from "@githost/repo/repo";
import {
  RUNNER_APP_ID,
  type Ability,
  type CommitProvenance,
  type PullCommit,
  type CheckSource,
  type GroupCheck,
  type ImportedFrom,
  type Issue,
  type IssueDependencies,
  type IssueDependency,
  type IssueEvent,
  type Label,
  type Milestone,
  type PendingReview,
  type Pull,
  type PullFile,
  type PullOverlap,
  type PullProvenance,
  type PullReview,
  type QueueEntry,
  type Reactions,
  type RequiredCheck,
  type ReviewComment,
  type User,
  type Viewer,
  type WaitingOn,
} from "../collab";
import type { Account, Named } from "../board-order";
import type { CheckRun, CommitStatus, Decision, DiffFile } from "../api";
import { pullPath, repoPath, runPath, sessionPath } from "../format";
import { webUrl } from "../web-url.ts";
import type { ReachMark } from "../reach";
import type { Commented, TimelineEntry, TimelineWindow } from "../timeline";
import type { Subject } from "../conversations-model";
import type { Services } from "../services/request";

/**
 * `call` against repo with the viewer's seal, counted as `what` on the page's budget. A grant
 * refusal re-makes it with a fresh seal (services.withSeal), counted again.
 */
export async function onRepo<T>(
  s: Services,
  what: string,
  call: (access: IssuesClient.CollabAccess) => Promise<T>,
): Promise<T> {
  const e = await s.env();
  return s.withSeal((on) => {
    s.budget.spend(what);
    return call({ RepoDomain: e.RepoDomain, token: on ?? undefined });
  });
}

/** Who an account id is, as the pages name people. */
export type People = (id: number) => User;

/** The most people one page names; past them, an id reads as its number. */
export const PEOPLE_NAMED = 1000;

/**
 * The people `ids` name, from one directory batch (none for none): the ids in chunks of the
 * directory's MAX_LOOKUP, every chunk's accounts and agents queries in the same batch, so it stays
 * one subrequest however many people a page holds, up to PEOPLE_NAMED.
 */
export async function people(
  s: Services,
  ids: readonly number[],
): Promise<People> {
  return (await peopleAndNames(s, ids, [], "")).who;
}

/**
 * The people `ids` name, and the account each of `names` (as an issue's `assignees:` writes them)
 * is, from the same one directory batch. A name with a "/" is an agent's login. A bare one is read
 * as the record reads it, `owner`'s agent of that name first, then the person's login; then, to
 * draw it, the one agent of that name among `ids` (who has worked here). Undefined where none is,
 * or where two owners' agents share the name: a page never guesses whose it is.
 */
export async function peopleAndNames(
  s: Services,
  ids: readonly number[],
  names: readonly string[],
  owner: string,
): Promise<{
  who: People;
  named: Named;
  /** Whether an id is an agent whose credentials are revoked: it can do nothing until it's restored. */
  revoked: (id: number) => boolean;
}> {
  const unique = [...new Set(ids)].slice(0, PEOPLE_NAMED);
  const key = (n: string) => n.replace(/^@/, "").toLowerCase();
  const bare = [...new Set(names.map(key))]
    .filter((n) => n !== "" && !n.includes("/"))
    .slice(0, PEOPLE_NAMED);
  // Agents named whole ("owner/name"): looked up too, in the same batch, only for whether each is
  // revoked, which a page says beside the name (a revoked agent still assigned does nothing).
  const whole = [...new Set(names.map(key))]
    .filter((n) => n.includes("/"))
    .slice(0, PEOPLE_NAMED);
  const accountsNamed = new Map<string, Account>();
  const wholeNamed = new Map<string, Account>();
  const named: Named = (n) =>
    n.includes("/")
      ? (wholeNamed.get(key(n)) ?? {
          login: n.replace(/^@/, ""),
          kind: "agent",
        })
      : accountsNamed.get(key(n));
  if (unique.length === 0 && bare.length === 0 && whole.length === 0)
    return {
      who: (id) => userOf({ accounts: new Map(), agents: new Map() }, id),
      named,
      revoked: () => false,
    };
  const chunks = <T>(xs: T[]): T[][] =>
    Array.from({ length: Math.ceil(xs.length / MAX_LOOKUP) }, (_, i) =>
      xs.slice(i * MAX_LOOKUP, (i + 1) * MAX_LOOKUP),
    );
  const accountChunks = chunks(unique.filter((id) => !isAgentId(id)));
  const agentChunks = chunks(unique.filter(isAgentId));
  const nameChunks = chunks(bare);
  const wholeChunks = chunks(whole);
  s.budget.spend("directory people by id");
  const all = await batch(await s.directory(), [
    ...accountChunks.map((c) => accountsByIdsQuery(c)),
    ...agentChunks.map((c) => agentsByIdsQuery(c)),
    ...nameChunks.map((c) => accountsByLoginsQuery(c)),
    ...nameChunks.map((c) =>
      agentsByLoginsQuery(c.map((n) => `${owner}/${n}`)),
    ),
    ...wholeChunks.map((c) => agentsByLoginsQuery(c)),
  ]);
  const rows = all.slice(0, accountChunks.length + agentChunks.length);
  const byName = all.slice(rows.length, all.length - wholeChunks.length);
  // The people first, then the owner's agents over them.
  for (const x of byName.flat())
    if ("asked" in x && typeof x.asked === "string") {
      if ("owner_id" in x)
        accountsNamed.set(x.asked.slice(x.asked.indexOf("/") + 1), {
          login: `${x.owner}/${x.name}`,
          kind: "agent",
          ...(x.revoked === 1 ? { revoked: true } : {}),
        });
      else if (x.type === "User")
        accountsNamed.set(x.asked, { login: x.login, kind: "user" });
    }
  for (const x of all.slice(all.length - wholeChunks.length).flat())
    if ("asked" in x && typeof x.asked === "string" && "owner_id" in x)
      wholeNamed.set(x.asked, {
        login: `${x.owner}/${x.name}`,
        kind: "agent",
        ...(x.revoked === 1 ? { revoked: true } : {}),
      });
  const accounts = new Map<number, NamedAccount>();
  const agents = new Map<number, NamedAgent>();
  const revoked = new Set<number>();
  // An agents query's rows carry their owner; an accounts query's don't.
  for (const x of rows.flat())
    if ("owner_id" in x) {
      agents.set(x.id, {
        login: `${x.owner}/${x.name}`,
        owner: x.owner,
        ownerType: x.owner_type,
        placeholder: x.placeholder === 1,
      });
      if (x.revoked === 1) revoked.add(x.id);
    } else accounts.set(x.id, { login: x.login, type: x.type });
  for (const n of bare.filter((b) => !accountsNamed.has(b))) {
    const here = new Set(
      [...agents.values()]
        .map((a) => a.login)
        .filter((l) => l.slice(l.indexOf("/") + 1).toLowerCase() === n),
    );
    const [login] = here;
    if (login !== undefined && here.size === 1)
      accountsNamed.set(n, { login, kind: "agent" });
  }
  const known: Names = { accounts, agents };
  return {
    who: (id) => userOf(known, id),
    named,
    revoked: (id) => revoked.has(id),
  };
}

interface NamedAccount {
  readonly login: string;
  readonly type: "User" | "Organization";
}
interface NamedAgent {
  readonly login: string;
  readonly owner: string;
  readonly ownerType: "User" | "Organization";
  /** An imported identity (the directory's placeholder): its bylines read "imported". */
  readonly placeholder: boolean;
}
/** Who a page's ids name, as userOf reads them. */
export interface Names {
  readonly accounts: ReadonlyMap<number, NamedAccount>;
  readonly agents: ReadonlyMap<number, NamedAgent>;
}

/**
 * An account id as a User. An owned agent is a Bot named `owner/name`, with its owner; an id the
 * directory doesn't know (deleted since) reads as its number.
 */
export function userOf(named: Names, id: number): User {
  const a = named.accounts.get(id);
  if (a !== undefined) return { login: a.login, type: a.type };
  const g = named.agents.get(id);
  if (g !== undefined)
    return {
      login: g.login,
      type: "Bot",
      agent_owner: { login: g.owner, type: g.ownerType },
      ...(g.placeholder ? { imported: true as const } : {}),
    };
  // A CI job's token or githost's own checks: names with no row in the directory.
  const bot = builtinBot(id);
  if (bot !== undefined) return { login: bot.login, type: "Bot" };
  // Nobody (an import githost couldn't tie to an account) is GitHub's "ghost", never the id 0.
  return {
    login: id === NOBODY ? "ghost" : String(id),
    type: "User",
    nobody: true,
  };
}

const iso = (ms: number): string => new Date(ms).toISOString();
const isoOrNull = (ms: number | null): string | null =>
  ms === null ? null : iso(ms);
/**
 * When an issue or comment was written, or null where nobody knows yet: an issue file whose adding
 * commit the record hasn't found (its time is 0), shown as nothing rather than as 1970.
 */
const writtenAt = (ms: number): string | null => (ms === 0 ? null : iso(ms));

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

/**
 * A listed pull's checks as its row draws them: rolled up, and the failing ones, required first;
 * null for a pull read alone (its page reads its head's checks itself) or a caller without
 * checks:read. Each failing one links its run, its check run in `repo`, or the URL its status gave.
 */
function listedChecksOf(
  p: Pulls.Stored | Pulls.Listed,
  repo: string | null,
): NonNullable<Pull["checks"]> | null {
  if (!("checks" in p) || p.checks === null || p.checks.state === null)
    return null;
  const { state, failing } = p.checks;
  return {
    state:
      state === "failure"
        ? "failing"
        : state === "pending"
          ? "pending"
          : "passing",
    failing: failing.map((f) => ({
      name: f.context,
      required: f.required,
      url:
        repo !== null && f.runId !== null
          ? runPath(repo, f.runId)
          : repo !== null && f.checkId !== null
            ? `${repoPath(repo)}/runs/${String(f.checkId)}`
            : webUrl(f.url),
    })),
  };
}

/**
 * The base's required checks as the gate read them at the head (MergeClient's merge box). A check
 * githost must run that only a report answers names its reporter, from the head's checks the page
 * read (`head`: its check runs and statuses), so the merge box can say who reported it.
 */
export function requiredChecksOf(
  checks: readonly Merge.RequiredCheck[],
  head: {
    readonly runs: readonly CheckRun[];
    readonly statuses: readonly CommitStatus[];
  } | null,
): RequiredCheck[] {
  const sourceOf = (context: string): CheckSource | null => {
    const run = head?.runs.find(
      (r) => r.name === context && r.workflow_run_id === null,
    );
    if (run !== undefined)
      return {
        type: "check_run",
        id: run.id,
        app_id: null,
        login: run.creator.login,
        run_id: null,
        url: run.details_url,
      };
    const st = head?.statuses.find((x) => x.context === context);
    return st === undefined
      ? null
      : {
          type: "status",
          id: st.id,
          app_id: null,
          login: st.creator.login,
          run_id: null,
          url: st.target_url,
        };
  };
  return checks.map((c) => ({
    context: c.context,
    app_id: c.runner ? RUNNER_APP_ID : null,
    // Nothing reported yet reads as pending at the gate, as on main.
    state: c.state,
    satisfied_by: null,
    reported_by: c.state === "reported" ? sourceOf(c.context) : null,
  }));
}

/** A merge group's required check as the queue page and merge box draw it. */
function groupCheckOf(c: Merge.RequiredCheck): GroupCheck {
  return {
    name: c.context,
    state: c.state,
    check_run_id: null,
    workflow: false,
    url: null,
    app_id: c.runner ? RUNNER_APP_ID : null,
    reported_by: null,
  };
}

/** A pull as the pages draw it (lib/collab.ts Pull). `repo`: its repository, for a list's links. */
export function pullOf(
  p: Pulls.Stored | Pulls.Listed,
  who: People,
  repo: string | null = null,
): Pull {
  const i = p.issue;
  return {
    number: p.number,
    state: i.state,
    title: i.title,
    body: i.body,
    user: who(i.author.accountId),
    via: i.author.via ?? null,
    labels: i.labels.map(labelOf),
    milestone: i.milestone === null ? null : milestoneOf(i.milestone),
    assignees: i.assignees.map(who),
    requested_reviewers: p.requestedReviewers.map(who),
    head: {
      ref: p.head.ref.replace(/^refs\/heads\//, ""),
      sha: p.head.oid,
      fork: p.head.repoId !== p.repoId,
      gone: p.head.goneAt !== null,
    },
    base: { ref: p.base.ref.replace(/^refs\/heads\//, ""), sha: p.base.oid },
    head_not_copied: Pulls.headMissing(p),
    draft: p.draft,
    merged: p.merged !== null,
    mergeable: p.mergeable === "unknown" ? null : p.mergeable === "clean",
    mergeable_state: mergeableStateOf(p),
    checks: listedChecksOf(p, repo),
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
    revision: p.revision,
    source: "",
    topic: null,
    merge_method: p.merged?.method ?? null,
    conflicts: null,
    waiting_on: waitingOf(p.waitingOn, who),
    // A list row's place in its base's queue is the list item's own `queue` (the page reads it); a
    // pull's own page sets its entry (readPull, pull/[n]).
    merge_queue_entry: null,
  };
}

/**
 * Who opened an issue, as a row names them. Credited to nobody (an issue file's author with no
 * account here, or an import githost couldn't tie to one), it's the name its commit wrote, unlinked,
 * never the account id 0.
 */
function openerOf(i: Issues.Val, who: People): Subject["author"] {
  if (i.author.accountId === NOBODY) {
    const named =
      i.file?.author ??
      i.importedFrom?.identity.replace(/\s*<[^>]*>$/, "") ??
      null;
    return {
      login: null,
      name: named ?? "ghost",
      kind: null,
      pushed_by: null,
      ...claimOf(i.file?.claimed, null),
    };
  }
  const author = who(i.author.accountId);
  return {
    login: author.login,
    name: author.login,
    kind: author.type === "Bot" ? "agent" : "user",
    pushed_by: null,
    ...claimOf(i.file?.claimed, author.login),
  };
}

/**
 * The name a file's commit gives, where it's someone other than who pushed it (`login`): a claim,
 * said as one. A name that's the pusher's own login says nothing more, so it isn't one.
 */
export const claimOf = (
  name: string | undefined,
  login: string | null,
): { claimed?: string } =>
  name === undefined || name.trim().toLowerCase() === login?.toLowerCase()
    ? {}
    : { claimed: name };

/**
 * An issue as a row of the Issues list (the gateway's conversations subject): a database issue, or,
 * from the list's `files` read, an issue file, under the number it's reached by either way.
 */
export function subjectOf(i: Issues.Val, who: People): Subject {
  return {
    id: `issue:${i.number}`,
    kind: "issue",
    diverged: false,
    title: i.title,
    state: i.state,
    // An issue file's board column, as its front matter says it.
    column: i.file?.column ?? null,
    rank: null,
    // A file's assignees as its front matter writes them, so one with no account here still shows.
    assignees:
      i.file?.assignees.map((a) => a.replace(/^@/, "")) ??
      i.assignees.map((id) => who(id).login),
    labels: i.labels.map((l) => l.name),
    author: openerOf(i, who),
    created: writtenAt(i.createdAt),
    updated: writtenAt(i.updatedAt),
    comments: i.comments,
    blocked: i.state === "open" && i.dependencies.blockedBy > 0,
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

/**
 * The page's Markdown bodies as HTML, in order (rest's bodiesHtml): at most 3 subrequests, the
 * repository's link facts, the directory's account kinds and one /code render. undefined for a
 * body past what one render answers, which the page shows as text.
 */
export async function bodies(
  s: Services,
  repo: { readonly repoId: number; readonly full: string },
  texts: readonly (string | null | undefined)[],
): Promise<(string | undefined)[]> {
  const [code, directory] = await Promise.all([s.code(), s.directory()]);
  const named = texts.some(
    (t) =>
      t !== null &&
      t !== undefined &&
      candidates(t, repo.full).logins.length > 0,
  );
  if (named) s.budget.spend("directory account kinds");
  return bodiesHtml(
    {
      directory,
      linkFacts: (numbers) =>
        onRepo(s, "repo link facts", (a) =>
          IssuesClient.linkFacts(a, repo.repoId, numbers),
        ),
      markdown: (params) => code.markdown(repo.full, params),
    },
    { full: repo.full },
    texts,
  );
}

// The conversation: an issue (or a pull request's issue part), its timeline window, its comments
// and events, and what the viewer may do, as lib/collab.ts and lib/timeline.ts draw them.

/** Each timeline item's people, for the page's one directory batch. */
export function timelineIds(w: Issues.TimelineWindow): number[] {
  return windowItems(w).flatMap((t): number[] => {
    // A comment's author, and the agents it asked to look now or mentioned (named on the page).
    if (t.kind === "comment")
      return [
        t.comment.author.accountId,
        ...(t.comment.reach ?? []).map((m) => m.accountId),
        ...(t.comment.mentioned ?? []).map((m) => m.accountId),
      ];
    const e = t.event;
    const d = e.data;
    return [
      ...(e.actor === null ? [] : [e.actor.accountId]),
      ...("assignee" in d ? [d.assignee] : []),
      ...("reviewer" in d && d.reviewer !== null ? [d.reviewer] : []),
      ...("handedFrom" in d ? [d.handedFrom.accountId] : []),
      ...("stopped" in d ? [d.stopped.accountId] : []),
    ];
  });
}

/**
 * The other repositories the window's cross-references come from, for the page's one readable
 * read (readableNames): at most MAX_READABLE, the rest left unnamed and so undrawn.
 */
export function sourceRepoIds(
  w: Issues.TimelineWindow,
  hereId: number,
): number[] {
  const ids = new Set<number>();
  for (const t of windowItems(w))
    if (
      t.kind === "event" &&
      t.event.source !== null &&
      t.event.source.repoId !== hereId
    )
      ids.add(t.event.source.repoId);
  return [...ids].slice(0, ReadsClient.MAX_READABLE);
}

/** Of `repos` (owner/name, at most MAX_READABLE), those the viewer reads, lowercase: one call, none for none. */
export async function readsNamed(
  s: Services,
  repos: readonly string[],
): Promise<ReadonlySet<string>> {
  if (repos.length === 0) return new Set();
  const answer = await s.withSeal(async (on) => {
    s.budget.spend("repo reads readable");
    const { reads } = await s.rest(on);
    return ReadsClient.readable(reads, {
      names: repos.map((r) => ({
        owner: r.slice(0, r.indexOf("/")),
        name: r.slice(r.indexOf("/") + 1),
      })),
    });
  });
  return new Set(answer.found.map((f) => f.asked.toLowerCase()));
}

/**
 * Which of `ids`, and of `names` (`owner/name`), the viewer reads now, each by its current `owner/name`: one readable read, none
 * for none. A repository they can't read is absent exactly as one that's gone (cross-repo-titles).
 */
export async function readableNames(
  s: Services,
  ids: readonly number[],
  names: readonly string[] = [],
): Promise<ReadonlyMap<number, string>> {
  if (ids.length === 0 && names.length === 0) return new Map();
  return s.withSeal(async (on) => {
    s.budget.spend("repo reads readable");
    const { reads } = await s.rest(on);
    const { found } = await ReadsClient.readable(reads, {
      names: names.flatMap((full) => {
        const [owner, name] = full.split("/");
        return owner === undefined || name === undefined
          ? []
          : [{ owner, name }];
      }),
      ids: ids.slice(0, ReadsClient.MAX_READABLE - names.length),
    });
    return new Map(
      found.map((f) => [f.repo.repoId, f.repo.ownerLogin + "/" + f.repo.name]),
    );
  });
}

const windowItems = (w: Issues.TimelineWindow): Issues.TimelineItem[] => [
  ...w.head,
  ...(w.middle?.items ?? []),
  ...w.tail,
];

/** The viewer's own reactions on one comment of a page (Issues.Viewer.reacted). */
export const mineOn = (
  viewer: Issues.Viewer,
  subject: Issues.ReactionSubject,
  id: number,
): Issues.Reaction[] =>
  (viewer.reacted ?? [])
    .filter((r) => r.subject === subject && r.subjectId === id)
    .map((r) => r.content);

export function reactionsOf(
  r: Issues.ReactionCounts,
  mine: readonly Issues.Reaction[] = [],
): Reactions {
  return {
    total_count: r.total,
    mine,
    "+1": r.counts["+1"],
    "-1": r.counts["-1"],
    laugh: r.counts.laugh,
    confused: r.counts.confused,
    heart: r.counts.heart,
    hooray: r.counts.hooray,
    rocket: r.counts.rocket,
    eyes: r.counts.eyes,
  };
}

export function commentOf(
  c: Issues.CommentVal,
  who: People,
  html: string | undefined,
  mine: readonly Issues.Reaction[],
): Commented {
  const user = who(c.author.accountId);
  return {
    id: c.commentId,
    body: c.body,
    ...(html === undefined ? {} : { body_html: html }),
    user,
    via: c.author.via ?? null,
    actor: user,
    created_at: writtenAt(c.createdAt),
    updated_at: writtenAt(c.updatedAt ?? c.createdAt),
    reactions: reactionsOf(c.reactions, mine),
    event: "commented",
    ...importedOf(c.importedFrom),
    ...(c.reach === undefined || c.reach.length === 0
      ? {}
      : {
          reach: c.reach.map((m) => ({
            agent: who(m.accountId).login,
            act: m.act,
          })),
        }),
    ...(c.mentioned === undefined || c.mentioned.length === 0
      ? {}
      : {
          mentioned: c.mentioned.map((m) => ({
            agent: who(m.accountId).login,
            at: m.heard === null ? null : iso(m.heard.at),
            session: m.heard?.session ?? null,
          })),
        }),
  };
}

/** An imported issue's or comment's `imported_from`, present only when it was imported. */
function importedOf(f: Issues.ImportedFrom | undefined): {
  imported_from?: ImportedFrom;
} {
  return f === undefined
    ? {}
    : {
        imported_from: {
          sha: f.sha,
          identity: f.identity,
          credit: f.credit,
          mapped_in: f.mappedIn,
        },
      };
}

/** Where the page names the repositories, for cross-references: this one. */
export interface Places {
  readonly origin: string;
  readonly here: { readonly repoId: number; readonly full: string };
  /** Other repositories the viewer reads, by id, to their `owner/name` (readableNames). */
  readonly readable?: ReadonlyMap<number, string> | undefined;
}

function sourceOf(
  src: Issues.Source,
  places: Places,
): IssueEvent["source"] | undefined {
  // Another repository is named only when the page's readable read says the viewer reads it; a
  // mention from one they can't read is left out, so it names nothing they can't see.
  const full =
    src.repoId === places.here.repoId
      ? places.here.full
      : places.readable?.get(src.repoId);
  if (full === undefined) return undefined;
  const pull = src.isPull === true;
  const path = `/${full}/${pull ? "pull" : "issues"}/${src.number}`;
  return {
    type: "issue",
    issue: {
      number: src.number,
      title: src.title ?? "",
      html_url: places.origin + path,
      repository: { full_name: full },
      ...(pull
        ? { pull_request: { url: path, merged_at: isoOrNull(src.mergedAt) } }
        : {}),
      ...(src.state === null ? {} : { state: src.state }),
    },
  };
}

/** An event as EventRow draws it; undefined for one the gateway never listed (decisions). */
export function eventOf(
  e: Issues.EventVal,
  who: People,
  places: Places,
): IssueEvent | undefined {
  const d = e.data;
  const base = {
    id: e.eventId,
    actor: e.actor === null ? null : who(e.actor.accountId),
    via: e.actor?.via ?? null,
    event: d.event,
    created_at: iso(e.at),
    commit_id: null,
  };
  const from = (h: { readonly accountId: number } | undefined) =>
    h === undefined ? {} : { handed_from: who(h.accountId) };
  const stopped = (s: Issues.StoppedAgent | undefined) =>
    s === undefined ? {} : { stopped: { agent: who(s.accountId), by: s.by } };
  switch (d.event) {
    case "decision":
    case "reviewed":
      return undefined;
    case "closed":
      return {
        ...base,
        commit_id: d.commitOid,
        state_reason:
          d.stateReason === "duplicate" ? "not_planned" : d.stateReason,
        ...(d.pull === null
          ? {}
          : {
              pull_request: {
                number: d.pull,
                url: `/${places.here.full}/pull/${d.pull}`,
              },
            }),
      };
    case "labeled":
    case "unlabeled":
      return { ...base, label: { name: d.label.name, color: d.label.color } };
    case "assigned":
    case "unassigned":
      return { ...base, assignee: who(d.assignee), ...from(d.handedFrom) };
    case "milestoned":
    case "demilestoned":
      return { ...base, milestone: d.milestone };
    case "renamed":
      return { ...base, rename: { from: d.from, to: d.to } };
    case "sub_issue_added":
    case "sub_issue_removed":
    case "parent_issue_added":
    case "parent_issue_removed":
    case "blocked_by_added":
    case "blocked_by_removed":
    case "blocking_added":
    case "blocking_removed":
      // One in another repository is named on the API's timeline only where the reader can open it
      // (access-set): here, without a read, the page says only that it's elsewhere.
      return d.repoId === undefined
        ? { ...base, related: { number: d.issue } }
        : { ...base, elsewhere: true };
    case "issue_type_added":
    case "issue_type_changed":
    case "issue_type_removed":
      return { ...base, issue_type: { name: d.typeName, from: d.fromName } };
    case "moved_columns_in_project":
      // A numbered issue moved on the board: drawn as an issue file's move is (EventRow's "moved").
      return { ...base, event: "moved", from: d.from, to: d.column };
    case "referenced":
      return {
        ...base,
        commit_id: d.commitOid,
        ...(d.heldOpen === undefined ? {} : { held_open: d.heldOpen }),
      };
    case "merged":
      return {
        ...base,
        commit_id: d.commitOid,
        ...(d.bypass === undefined ? {} : { bypass: d.bypass }),
      };
    case "cross-referenced": {
      if (e.source === null) return base;
      const source = sourceOf(e.source, places);
      return source === undefined ? undefined : { ...base, source };
    }
    case "head_ref_pushed":
    case "head_ref_force_pushed":
      return { ...base, commit_id: d.after, before: d.before };
    case "review_requested":
    case "review_request_removed":
      return {
        ...base,
        ...(d.reviewer === null ? {} : { requested_reviewer: who(d.reviewer) }),
        ...from(d.handedFrom),
      };
    case "auto_merge_disabled":
      return {
        ...base,
        reason: d.reason,
        ...from(d.handedFrom),
        ...stopped(d.stopped),
      };
    case "auto_merge_enabled":
    case "auto_merge_refused":
      return { ...base, reason: d.reason };
    case "removed_from_merge_queue":
      return {
        ...base,
        reason: d.code,
        detail: d.detail,
        ...stopped(d.stopped),
      };
    default:
      return base;
  }
}

/**
 * The timeline window as lib/timeline.ts reads it. The gateway never listed decision events, so
 * they're left out of what's drawn (the window's total still counts them).
 */
export function windowOf(
  w: Issues.TimelineWindow,
  who: People,
  places: Places,
  html: ReadonlyMap<number, string | undefined>,
  viewer: Issues.Viewer,
  reviewed: (reviewId: number) => TimelineEntry | undefined = () => undefined,
): TimelineWindow {
  const entries = (items: readonly Issues.TimelineItem[]): TimelineEntry[] =>
    items.flatMap((t): TimelineEntry[] => {
      if (t.kind === "comment")
        return [
          commentOf(
            t.comment,
            who,
            html.get(t.comment.commentId),
            mineOn(viewer, "issue-comment", t.comment.commentId),
          ),
        ];
      if (t.event.data.event === "reviewed") {
        const r = reviewed(t.event.data.reviewId);
        return r === undefined ? [] : [r];
      }
      const e = eventOf(t.event, who, places);
      return e === undefined ? [] : [e];
    });
  // Whole only when the head and tail hold every item: repo's byte budget can cut a short
  // timeline's head too, and then the gap shows from headEnd.
  const whole = w.middle === null && w.head.length + w.tail.length === w.total;
  return {
    head: entries(w.head),
    slice: entries(w.middle?.items ?? []),
    tail: entries(w.tail),
    total: w.total,
    at: whole
      ? null
      : {
          slice: w.middle?.from ?? null,
          sliceEnd: (w.middle?.from ?? 0) + (w.middle?.items.length ?? 0),
          tail: w.tailFrom,
          headEnd: w.head.length,
          headNext: w.headNext,
          sliceNext: w.middle?.next ?? null,
        },
  };
}

/** What the viewer may do, as abilities() reads it (lib/collab.ts Viewer). */
export function viewerOf(v: Issues.Viewer): Viewer {
  const map: [Ability, Issues.ViewerAction][] = [
    ["can_comment", "comment"],
    ["can_edit", "edit"],
    ["can_close", "close"],
    ["can_label", "triage"],
  ];
  const reasons: NonNullable<Viewer["reasons"]> = {};
  const out: Viewer = { reasons };
  for (const [k, a] of map) {
    const c = v.can[a];
    out[k] = c.allowed;
    // Labels, assignees and milestone: the Repo's triage refusal is about every triage action
    // (its hint, "ask a maintainer", would win in abilities()); the role rule names what's withheld.
    if (!c.allowed)
      reasons[k] = {
        reason: c.reason ?? "",
        ...(c.hint === null || k === "can_label" ? {} : { hint: c.hint }),
      };
  }
  return out;
}

/**
 * An issue's dependencies as its page shows them. Those in this repository, which whoever reads the
 * issue reads too; one anywhere else isn't drawn, and an open blocker among them is only said to be
 * there (the issue's own count of open blockers is more than those shown).
 */
export function dependenciesOf(
  i: Issues.Val,
  d: Issues.Dependencies,
  hereId: number,
): IssueDependencies {
  const shown = (all: readonly Issues.Dependency[]): IssueDependency[] =>
    all
      .filter((x) => x.repoId === hereId)
      .map((x) => ({
        number: x.number,
        title: x.title,
        state: x.state,
        state_reason: x.stateReason,
      }));
  const blocked_by = shown(d.blockedBy);
  return {
    blocked_by,
    blocking: shown(d.blocking),
    hidden:
      i.dependencies.blockedBy >
      blocked_by.filter((x) => x.state === "open").length,
  };
}

/** An issue as the issue page draws it (lib/collab.ts Issue). */
export function issueOf(
  i: Issues.Val,
  who: People,
  viewer: Issues.Viewer,
  html: string | undefined,
): Issue {
  return {
    number: i.number,
    state: i.state,
    state_reason: i.stateReason === "duplicate" ? "not_planned" : i.stateReason,
    title: i.title,
    body: i.body,
    ...(html === undefined ? {} : { body_html: html }),
    user: who(i.author.accountId),
    via: i.author.via ?? null,
    labels: i.labels.map(labelOf),
    assignees: i.assignees.map(who),
    milestone: i.milestone === null ? null : milestoneOf(i.milestone),
    ...(i.parent === null ? {} : { parent: i.parent }),
    ...(i.subIssues.total === 0 ? {} : { sub_issues: i.subIssues }),
    blocked: i.dependencies.blockedBy > 0,
    ...(i.type === null
      ? {}
      : {
          type: {
            name: i.type.name,
            description: i.type.description,
            color: i.type.color,
          },
        }),
    locked: i.locked,
    comments: i.comments,
    ...(i.isPull ? { pull_request: { merged_at: isoOrNull(i.mergedAt) } } : {}),
    closed_at: isoOrNull(i.closedAt),
    created_at: writtenAt(i.createdAt),
    updated_at: iso(i.updatedAt),
    closed_by: i.closedBy === null ? null : who(i.closedBy.accountId),
    reactions: reactionsOf(i.reactions, viewer.reactions),
    viewer: viewerOf(viewer),
    ...importedOf(i.importedFrom),
  };
}

/**
 * One entry of a base's merge queue (MergeQueueClient.readQueue) as the queue page and a pull's merge
 * box draw it: its place and state, who queued it, its pull's title and author, and its group. The
 * group's required checks are CI's (commit-checks).
 */
export function queueEntryOf(
  e: MergeQueue.EntryVal,
  base: string,
  who: People,
): QueueEntry {
  return {
    pull_number: e.number,
    position: e.position,
    state: e.state,
    enqueued_at: iso(e.enqueuedAt),
    enqueuer: who(e.enqueuer.accountId),
    base_ref: base,
    head_sha: e.head,
    merge_group:
      e.group === null
        ? null
        : {
            head_sha: e.group.head,
            head_ref: e.group.ref,
            base_sha: e.group.base,
          },
    waiting_ahead: e.waitingAhead,
    // The pull's title and who opened it; null when its row is gone.
    title: e.title,
    user: e.author === null ? null : who(e.author.accountId),
    checks:
      e.checks === null
        ? null
        : {
            state: e.checks.state,
            waiting: e.checks.waiting,
            contexts: e.checks.contexts.map(groupCheckOf),
          },
  };
}

/** The account ids a queue's entries name: who queued each, and who opened its pull. */
export function queueIds(entries: readonly MergeQueue.EntryVal[]): number[] {
  return entries.flatMap((e) => [
    e.enqueuer.accountId,
    ...(e.author === null ? [] : [e.author.accountId]),
  ]);
}

/** A pull's own entry in its base's merge queue (GET /pulls/:n's queueEntry), as its pages draw it. */
export function pullQueueEntry(p: Pulls.Val, who: People): QueueEntry | null {
  return p.queueEntry === null
    ? null
    : queueEntryOf(p.queueEntry, p.base.ref, who);
}

/** A pull request as its pages' header reads it: GET /pulls/:n (1), then its people (1). */
export async function readPull(
  s: Services,
  repoId: number,
  number: number,
): Promise<{ stored: Pulls.Val; pull: Pull; who: People }> {
  const stored = await onRepo(s, "repo pull", (a) =>
    PullsClient.get(a, repoId, number),
  );
  const who = await people(s, [
    ...pullIds(stored),
    ...(stored.queueEntry === null ? [] : queueIds([stored.queueEntry])),
  ]);
  return {
    stored,
    pull: {
      ...pullOf(stored, who),
      merge_queue_entry: pullQueueEntry(stored, who),
    },
    who,
  };
}

/** A commit as compare lists it, with the account its email names, as the pull pages draw it. */
export function pullCommitOf(c: {
  readonly oid: string;
  readonly parents: readonly string[];
  readonly message: string;
  readonly author: { name: string; email: string; at: number };
  readonly committer: { name: string; email: string; at: number };
  readonly provenance: CommitProvenance;
  readonly account: { login: string; type: "User" | "Bot" } | null;
}): PullCommit {
  const sig = (x: { name: string; email: string; at: number }) => ({
    name: x.name,
    email: x.email,
    date: iso(x.at),
  });
  return {
    sha: c.oid,
    commit: {
      message: c.message,
      author: sig(c.author),
      committer: sig(c.committer),
    },
    author:
      c.account === null
        ? null
        : { login: c.account.login, type: c.account.type },
    parents: c.parents.map((sha) => ({ sha })),
    provenance: c.provenance,
  };
}

/**
 * A pull's viewer as abilities() reads it: the issue part's, and whether they may give a verdict
 * (the Repo's `approve`: pulls:review's write, never on their own pull request). Commenting is the
 * issue part's can_comment.
 */
export function pullViewerOf(v: Pulls.Viewer, p: Pulls.Stored): Viewer {
  const out = viewerOf(v);
  const reasons = out.reasons ?? {};
  const review = v.pull.approve;
  out.can_review = review.allowed;
  if (!review.allowed)
    reasons.can_review = {
      reason: review.reason ?? "",
      ...(review.hint === null ? {} : { hint: review.hint }),
    };
  // Applying a suggestion commits onto the head branch (repo's POST /pulls/:n/suggestions, which
  // asks the viewer may push it): offered on an open pull whose head is here, to its author and
  // to writers, as the gateway did.
  const open = p.issue.state === "open" && p.merged === null;
  const headHere = p.head.repoId === p.repoId;
  const writer =
    v.role === "write" || v.role === "maintain" || v.role === "admin";
  const author = v.account !== null && v.account === p.issue.author.accountId;
  out.can_apply_suggestion = open && headHere && (writer || author);
  if (!out.can_apply_suggestion)
    reasons.can_apply_suggestion = {
      reason: !open
        ? "Suggestions apply only to an open pull request."
        : !headHere
          ? "This pull request's branch is in another repository: apply the change there."
          : "Only the author and people with write access can apply suggestions.",
    };
  out.reasons = reasons;
  return out;
}

/** A submitted review as the pull pages draw it (lib/collab.ts PullReview); null for a pending one. */
export function reviewOf(r: Pulls.ReviewVal, who: People): PullReview | null {
  if (r.state === "PENDING" || r.submittedAt === null) return null;
  return {
    id: r.reviewId,
    user: who(r.author.accountId),
    via: r.author.via ?? null,
    body: r.body === "" ? null : r.body,
    state: r.state,
    commit_id: r.commitOid,
    submitted_at: iso(r.submittedAt),
    revision: r.revision,
    ...marksOf(r.reach, who),
  };
}

/** A review's or line comment's `reach`, by login: present only when it asked an agent to look now. */
function marksOf(
  reach: readonly Issues.ReachMark[] | undefined,
  who: People,
): { reach?: ReachMark[] } {
  return reach === undefined || reach.length === 0
    ? {}
    : {
        reach: reach.map((m) => ({
          agent: who(m.accountId).login,
          act: m.act,
        })),
      };
}

/** A line comment as the diff draws it (lib/collab.ts ReviewComment). */
export function lineCommentOf(
  c: Pulls.ReviewCommentVal,
  who: People,
  viewer: Issues.Viewer,
): ReviewComment {
  return {
    id: c.commentId,
    pull_request_review_id: c.reviewId,
    diff_hunk: c.diffHunk,
    path: c.path,
    commit_id: c.commitOid,
    original_commit_id: c.originalCommitOid,
    user: who(c.author.accountId),
    via: c.author.via ?? null,
    body: c.body,
    created_at: iso(c.createdAt),
    updated_at: iso(c.updatedAt ?? c.createdAt),
    ...(c.inReplyTo === null ? {} : { in_reply_to_id: c.inReplyTo }),
    start_line: c.startLine,
    line: c.line,
    original_line: c.originalLine,
    side: c.side,
    subject_type: "line",
    reactions: reactionsOf(
      c.reactions,
      mineOn(viewer, "review-comment", c.commentId),
    ),
    ...marksOf(c.reach, who),
  };
}

const NO_REACTIONS: Reactions = {
  total_count: 0,
  "+1": 0,
  "-1": 0,
  laugh: 0,
  confused: 0,
  heart: 0,
  hooray: 0,
  rocket: 0,
  eyes: 0,
};

/** The viewer's pending review as the diff draws it: each draft comment by its id, to edit or delete. */
export function pendingOf(
  p: Pulls.PendingReviewVal,
  who: People,
  now: number,
): PendingReview {
  const r = p.review;
  // Repo keeps no time on a draft, so the page shows none (ReviewThread); `now` only orders the
  // drafts after the posted comments.
  const at = iso(now);
  return {
    review: {
      id: r.reviewId,
      body: r.body === "" ? null : r.body,
      commit_id: r.commitOid,
    },
    comments: p.comments.map((c) => ({
      id: c.commentId,
      pull_request_review_id: r.reviewId,
      diff_hunk: c.diffHunk ?? "",
      path: c.path,
      commit_id: r.commitOid,
      original_commit_id: r.commitOid,
      user: who(r.author.accountId),
      body: c.body,
      created_at: at,
      updated_at: at,
      start_line: c.startLine ?? null,
      line: c.line,
      original_line: c.line,
      side: c.side ?? "RIGHT",
      subject_type: "line",
      reactions: NO_REACTIONS,
    })),
  };
}

/** The people a pull page's reviews and line comments name. */
export function reviewIds(
  reviews: readonly Pulls.ReviewVal[],
  threads: readonly Pulls.ReviewThreadVal[],
  pending: Pulls.PendingReviewVal | null,
): number[] {
  return [
    // Each author, and the agents each asked to look now (named in its mark).
    ...reviews.flatMap((r) => [
      r.author.accountId,
      ...(r.reach ?? []).map((m) => m.accountId),
    ]),
    ...threads.flatMap((t) =>
      t.comments.flatMap((c) => [
        c.author.accountId,
        ...(c.reach ?? []).map((m) => m.accountId),
      ]),
    ),
    ...(pending === null ? [] : [pending.review.author.accountId]),
  ];
}

/** An engine diff's file as the Files tab draws it (lib/collab.ts PullFile, GitHub's names). */
export function pullFileOf(f: DiffFile): PullFile {
  return {
    filename: f.path,
    status: f.status === "deleted" ? "removed" : f.status,
    // Unread under the diff budget (a side past 4 MiB): 0, as main's v3 answered it.
    additions: f.additions ?? 0,
    deletions: f.deletions ?? 0,
    changes: (f.additions ?? 0) + (f.deletions ?? 0),
    ...(f.patch === null ? {} : { patch: f.patch }),
    ...(f.omitted === undefined || f.omitted === null
      ? {}
      : { omitted: f.omitted }),
    ...(f.oldPath === null || f.oldPath === f.path
      ? {}
      : { previous_filename: f.oldPath }),
    ...(f.hl === undefined ? {} : { hl: f.hl }),
  };
}

/**
 * The pull with what its merge box says (GET /pulls/:n/merge): what blocks its merge, how each
 * method would go, auto-merge, and whether the viewer may merge. A base whose rule asks for a
 * merge queue says so as a blocker.
 */
/**
 * Where a pull stands with its base's merge queue, from GET pull, and what the viewer may do there:
 * `mayMerge` is their permission to merge (write), whatever blocks a merge now.
 */
export interface QueueStanding {
  readonly required: boolean;
  readonly queued: boolean;
  readonly mayMerge: boolean;
  readonly me: string | undefined;
}

/**
 * The merge box's facts on a pull, and the viewer's merge, enqueue and dequeue, by the gateway's
 * rules (pulls/viewer.ts): "Merge when ready" for whoever may merge an open, ready, conflict-free
 * pull that isn't queued or waiting yet, on a base that merges through a queue; out again for
 * whoever turned auto-merge on, the author, or anyone who may merge.
 */
export function withMergeBox(
  pull: Pull,
  box: Merge.MergeBox,
  who: People,
  q: QueueStanding,
): Pull {
  const g = box.gate;
  const m = g.methods;
  // What isn't met is said to everyone alike, whoever may skip it.
  const unmet = [...g.blockers, ...g.bypassed];
  const blockerOf = ({ rule, reason, hint, scope }: Merge.Blocker) => ({
    rule,
    reason,
    hint,
    scope,
  });
  const method = (x: Merge.MethodState) => ({
    state: x.state,
    conflicts: x.conflicts.length === 0 ? null : [...x.conflicts],
  });
  const conflicted =
    m === null
      ? undefined
      : [m.merge, m.squash, m.rebase].find((x) => x.state === "conflict");
  const viewer = pull.viewer ?? {};
  const reasons = viewer.reasons ?? {};
  const mine = g.blockers.find((b) => b.scope === "you") ?? g.blockers[0];
  // Write comes first, as main's: a reader is told that, not what blocks the merge for writers.
  if (
    !box.canMerge &&
    !q.mayMerge &&
    pull.state === "open" &&
    pull.merged !== true
  )
    reasons.can_merge = {
      reason: `Only people with write access to ${pull.base.ref} can merge.`,
    };
  else if (!box.canMerge && mine !== undefined)
    reasons.can_merge = { reason: mine.reason, hint: mine.hint };
  const open = pull.state === "open" && pull.merged !== true;
  const conflict = conflicted !== undefined;
  const waiting = box.autoMerge !== null;
  // Nothing the pull request itself still needs (reviews, its checks, behind its base: a queue builds
  // on the base as it is), so it can join the queue now (MergeBox's `ready`).
  const queueReady = !unmet.some(
    (b) => b.scope === "pull" && b.rule !== "strict",
  );
  const enqueue =
    !q.required || !open
      ? { reason: "not queued", hint: "its base doesn't merge through a queue" }
      : q.queued
        ? { reason: "queued", hint: "it's in the merge queue" }
        : waiting
          ? {
              reason: "waiting",
              hint: "it joins the merge queue once it's ready",
            }
          : !q.mayMerge
            ? { reason: "not permitted", hint: "you can't merge here" }
            : pull.draft === true
              ? { reason: "draft", hint: "mark it ready for review first" }
              : conflict
                ? {
                    reason: "conflict",
                    hint: `it conflicts with ${pull.base.ref}; rebase it first`,
                  }
                : !box.canAutoMerge && !queueReady
                  ? {
                      // Not ready yet, it joins later only by auto-merge (Merge when ready), which the
                      // repository's settings turn on (Repo: canAutoMerge = writer && allowAutoMerge).
                      // Ready now, it's added at once (enqueue), which needs no auto-merge.
                      reason: "auto-merge off",
                      hint: "Merge when ready needs auto-merge, which is off for this repository. Its admins turn it on in Settings › General, under Pull requests",
                    }
                  : null;
  if (enqueue !== null) reasons.can_enqueue = enqueue;
  // Who queued it: the queue entry's enqueuer, else who turned on auto-merge (main's viewer.ts).
  const by =
    pull.merge_queue_entry?.enqueuer.login ??
    (box.autoMerge === null
      ? undefined
      : who(box.autoMerge.enabledBy.accountId).login);
  const same = (x: string | undefined) =>
    x !== undefined &&
    q.me !== undefined &&
    x.toLowerCase() === q.me.toLowerCase();
  const dequeue =
    !q.queued && !waiting
      ? { reason: "not queued", hint: "it isn't in the merge queue" }
      : same(by) || same(pull.user.login) || q.mayMerge
        ? null
        : {
            reason: "not permitted",
            hint: "only who queued it, the author, or someone who may merge takes it out",
          };
  if (dequeue !== null) reasons.can_dequeue = dequeue;
  return {
    ...pull,
    merge_blockers: unmet.map(blockerOf),
    ...(box.canMerge && g.bypassed.length > 0
      ? { merge_bypass: g.bypassed.map(blockerOf) }
      : {}),
    ...(m === null
      ? {}
      : {
          mergeability: {
            merge: method(m.merge),
            squash: method(m.squash),
            rebase: method(m.rebase),
          },
        }),
    conflicts: conflicted === undefined ? null : [...conflicted.conflicts],
    merge_queue_required: unmet.some((b) => b.rule === "merge_queue"),
    auto_merge:
      box.autoMerge === null
        ? null
        : {
            enabled_by: who(box.autoMerge.enabledBy.accountId),
            merge_method: box.autoMerge.method,
          },
    viewer: {
      ...viewer,
      can_merge: box.canMerge,
      can_enqueue: enqueue === null,
      can_dequeue: dequeue === null,
      reasons,
    },
  };
}

/** A decision the viewer holds, as the review form reads it (lib/api.ts Decision). */
export function decisionOf(d: Decisions.Read, who: People): Decision {
  const v = d.viewer;
  return {
    id: d.id,
    kind: d.kind,
    state: d.state,
    subject: { type: "pull_request", number: d.subject },
    ...(v === null
      ? {}
      : {
          viewer: {
            approve: v.approve.allowed
              ? { allowed: true, counts: v.approve.counts }
              : { allowed: false },
            feedback: { allowed: v.feedback.allowed },
            delegate: v.delegate.allowed
              ? {
                  allowed: true,
                  asker:
                    v.delegate.asker === null ? null : who(v.delegate.asker),
                  suggested: v.delegate.suggested.map(who),
                }
              : { allowed: false },
          },
        }),
  };
}

/** The people a decision's viewer names (its asker and suggestions). */
export function decisionIds(d: Decisions.Read): number[] {
  const v = d.viewer;
  if (v === null || !v.delegate.allowed) return [];
  return [
    ...(v.delegate.asker === null ? [] : [v.delegate.asker]),
    ...v.delegate.suggested,
  ];
}

/**
 * A pull's provenance from its sessions (GET /pulls/:n): each session linked on its agent's page,
 * and the agents that pushed, with whom each acts for. Repo answers the newest 20, oldest first,
 * and `total` counts every session the pull has had: past those, the page says so.
 */
export function provenanceOf(
  sessions: readonly Pulls.Session[],
  total: number,
  who: People,
): PullProvenance {
  const agents = [...new Set(sessions.map((x) => x.agentId))].map((id) => {
    const u = who(id);
    return {
      login: u.login,
      id,
      on_behalf_of:
        u.agent_owner === undefined || u.agent_owner === null
          ? null
          : { login: u.agent_owner.login, id: null },
    };
  });
  return {
    // Repo keeps no way a session was attached: "trailer" draws none.
    sessions: sessions.map((x) => ({
      url: sessionPath(who(x.agentId).login, x.sessionId),
      via: "trailer",
    })),
    agents,
    truncated: total > sessions.length,
  };
}

/**
 * One other branch or pull request changing this pull's files (GET /overlaps?pull=), as the merge
 * box's "Other branches changing these files" draws it: who pushed there last, and whom they act for.
 */
export function overlapOf(
  g: Overlaps.Group,
  who: People,
  repo: string,
): PullOverlap {
  const agent = g.agentId === null ? null : who(g.agentId);
  return {
    ref: g.ref,
    branch: g.branch,
    pull_request:
      g.pull === null
        ? null
        : { number: g.pull, html_url: pullPath(repo, g.pull) },
    agent: agent === null ? null : { login: agent.login, type: agent.type },
    on_behalf_of: g.ownerId === null ? null : { login: who(g.ownerId).login },
    pushed_at: iso(g.pushedAt),
    paths: [...g.paths],
  };
}

/** The account ids an overlap read names: each group's pusher and whom they act for. */
export function overlapIds(o: Overlaps.Groups): number[] {
  return o.groups.flatMap((g) => [
    ...(g.agentId === null ? [] : [g.agentId]),
    ...(g.ownerId === null ? [] : [g.ownerId]),
  ]);
}
