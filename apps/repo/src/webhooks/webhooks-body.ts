// A delivery's body: GitHub's payload for the event, built in `prepare` from this repository's own
// rows. Issues, pulls, comments, reviews, releases, runs and checks are local SQL; what isn't local
// is read in a fixed number of calls, the same however large the event's subject is:
// - everyone and every fork the body names, in one directory batch. The body is shaped twice: first
//   with a lookup that records each id asked for, then with their names, so no id is ever missed.
// - an issue file's people, whose names are in its front matter: 2 at most.
// - the commits, for the events whose payload carries them, from the engine: at most PUSH_READS for
//   a push, one for a run, a suite or a status (and a fork head's loan of its packs before it).
//
// The rows are read when the delivery is prepared, usually within a second of the event and up to
// hours after it for a retry. What the event itself decides is the event's (asOf): an `opened`
// issue is open, an `in_progress` job isn't finished, a `synchronize` is at the head it pushed.
import { issueId } from "@githost/github-shapes/ids";
import {
  checkRunPayload,
  checkSuitePayload,
  statusPayload,
  workflowJobPayload,
  workflowRunPayload,
  type PullAtFacts,
} from "@githost/github-shapes/ci";
import {
  commentShape,
  issueShape,
  issueTypeShape,
  labelShape,
  milestoneShape,
} from "@githost/github-shapes/issues";
import { person } from "@githost/github-shapes/people";
import {
  pullShape,
  reviewCommentShape,
  reviewShape,
  threadShape,
  type ForkNaming,
  type PullShaping,
} from "@githost/github-shapes/pulls";
import {
  createPayload,
  deletePayload,
  isZeroOid,
  pushPayload,
  type ChangeFacts,
  type CommitFacts,
} from "@githost/github-shapes/push";
import { releasePayload } from "@githost/github-shapes/releases";
import { repoMinimalShape, repoNamedShape } from "@githost/github-shapes/repos";
import {
  changesOf,
  deliveryBody,
  issueCommentPayload,
  issuesPayload,
  labelPayload,
  memberPayload,
  milestonePayload,
  pullRequestPayload,
  pullRequestReviewPayload,
  repositoryObject,
  reviewCommentPayload,
  type EventFacts,
  type WebhookEvent,
} from "@githost/github-shapes/webhooks";
import { isRole } from "@githost/github-shapes/permissions";
import { HttpError } from "@githost/lib/http-error";
import {
  protectionPayload,
  type ProtectionEventRule,
} from "@githost/github-shapes/protection";
import { CONCLUSIONS } from "../ci/ci-jobs-ops.ts";
import * as CiRunsSql from "../ci/ci-runs-sql.ts";
import * as CiSql from "../ci/ci-sql.ts";
import * as Words from "../events/words.ts";
import type * as Ci from "../ci/ci.ts";
import { codeGrant } from "../code/code-ops.ts";
import type * as Events from "../events/events.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import type * as Issues from "../issues/issues.ts";
import * as MergeQueueOps from "../merge-queue/merge-queue-ops.ts";
import * as ProtectionSql from "../protection/protection-sql.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import type * as Pulls from "../pulls/pulls.ts";
import * as RecordNumbers from "../record/record-numbers.ts";
import type * as RecordSql from "../record/record-sql.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import * as ReleasesSql from "../releases/releases-sql.ts";
import type * as Releases from "../releases/releases.ts";
import { mostSpecific } from "../repo/patterns.ts";
import type * as Repo from "../repo/repo.ts";
import type { SqlStorage } from "@cloudflare/workers-types";

/** Engine reads a push's body makes, at most: its commits, then the head commit when they lack it. */
const PUSH_READS = 2;
/** Commits a push lists (GitHub: 2,048), the engine's page: the oldest of them. */
const PUSH_COMMITS = 250;
/** Branches a status lists (GitHub's 10), and open pulls a run, suite or check does. */
const AT_COMMIT = 10;

const HEADS = "refs/heads/";

/** The event's own part of a body, for a lookup of names. Null when its subject has gone. */
type Shaped = (s: PullShaping) => Readonly<Record<string, unknown>> | null;

type Payload = Events.Val["payload"];

const text = (p: Payload, key: string): string | undefined => {
  const v = p[key];
  return typeof v === "string" ? v : undefined;
};
const num = (p: Payload, key: string): number | undefined => {
  const v = p[key];
  return typeof v === "number" ? v : undefined;
};
const object = (v: Events.Json | undefined): Payload =>
  typeof v === "object" && v !== null && !(v instanceof Array) ? { ...v } : {};

// ---- as the event had it ----

/** Which state an issue's or a pull's action leaves it in; another action says nothing of it. */
const STATE_AFTER: ReadonlyMap<string, Issues.Val["state"]> = new Map([
  ["opened", "open"],
  ["reopened", "open"],
  ["closed", "closed"],
]);

/** The issue, or a pull's issue part, in the state its event left it in. */
function issueAsOf(
  issue: Issues.Val,
  action: string | null,
  at: Repo.Millis,
): Issues.Val {
  const state = STATE_AFTER.get(action ?? "");
  if (state === undefined || state === issue.state) return issue;
  return state === "open"
    ? { ...issue, state, stateReason: null, closedAt: null, closedBy: null }
    : { ...issue, state, closedAt: at };
}

/** The pull in the state its event left it in, at the head a push moved it to. */
function pullAsOf(
  pull: Pulls.Val,
  action: string | null,
  ev: Events.Val,
): Pulls.Val {
  const issue = issueAsOf(pull.issue, action, ev.at);
  const after =
    action === "synchronize" ? text(ev.payload, "after") : undefined;
  return {
    ...pull,
    issue,
    merged: issue.state === "open" ? null : pull.merged,
    head: after === undefined ? pull.head : { ...pull.head, oid: after },
  };
}

/** A status before `completed`, as an event names it. */
const UNFINISHED: ReadonlyMap<string, Ci.Status> = new Map([
  ["queued", "queued"],
  ["waiting", "waiting"],
  ["pending", "pending"],
  ["requested", "queued"],
  ["in_progress", "in_progress"],
]);

/** What the event says of a run's, suite's, job's or check's progress; {} when it says nothing. */
function progressAsOf(p: Payload): {
  readonly status?: Ci.Status;
  readonly conclusion?: Ci.Conclusion | null;
} {
  const status = text(p, "status");
  const unfinished = UNFINISHED.get(status ?? "");
  if (unfinished !== undefined) return { status: unfinished, conclusion: null };
  const conclusion = CONCLUSIONS.find((c) => c === p["conclusion"]);
  return status === "completed" && conclusion !== undefined
    ? { status, conclusion }
    : {};
}

/** A job or check as its event had it: one not finished then hasn't ended, one queued hasn't started. */
function checkAsOf(c: Ci.CheckVal, p: Payload): Ci.CheckVal {
  const was = progressAsOf(p);
  return {
    ...c,
    ...was,
    ...(was.conclusion === null ? { completedAt: null } : {}),
    ...(was.status === "queued" ? { startedAt: null, steps: [] } : {}),
  };
}

// ---- the engine's reads ----

/** One engine read, under the Domain's own grant; null when the engine refuses it. 1 subrequest. */
async function read<T>(
  context: Repo.Context,
  action: "commits" | "commit" | "compare" | "log",
  params: Readonly<Record<string, unknown>>,
  pull: number | null = null,
): Promise<T | null> {
  const answer = await context.ports.engine.code<T>(
    await codeGrant(context, null, "code", pull),
    action,
    params,
  );
  return answer.ok ? answer.value : null;
}

type WithFiles = CommitFacts & { readonly files: readonly ChangeFacts[] };

/**
 * A commit, or null when the engine doesn't have it. 1 subrequest, and 1 more when an open pull from
 * a fork is at it: the loan of the fork's packs, where alone it may be. A fork that lends nothing
 * now (its author can't read it any longer) leaves what this repository holds itself.
 */
async function commitOf(
  context: Repo.Context,
  oid: Repo.Oid,
): Promise<CommitFacts | null> {
  const { sql, entity } = context;
  const fork = PullsSql.selectOpenAtHead(sql, oid, AT_COMMIT).find(
    (n) => PullsSql.selectRow(sql, n)?.headRepoId !== entity.repoId,
  );
  const ask = (pull: number | null) =>
    read<readonly (CommitFacts | null)[]>(
      context,
      "commits",
      { oids: [oid] },
      pull,
    );
  let found: readonly (CommitFacts | null)[] | null;
  try {
    found = await ask(fork ?? null);
  } catch (error) {
    if (!(error instanceof HttpError && error.status === 422)) throw error;
    found = await ask(null);
  }
  return found?.[0] ?? null;
}

interface Pushed {
  readonly commits: readonly CommitFacts[];
  readonly head: CommitFacts | null;
  readonly changes: readonly ChangeFacts[];
}

/**
 * What a push brought: the commits its new tip has and its old one hadn't (a new branch's: the
 * default branch hadn't), and what they changed. At most PUSH_READS calls.
 */
async function pushed(
  context: Repo.Context,
  ref: string,
  before: Repo.Oid,
  after: Repo.Oid,
): Promise<Pushed> {
  if (isZeroOid(after)) return { commits: [], head: null, changes: [] };
  const alone = async (oid: Repo.Oid): Promise<Pushed> => {
    const head = await read<WithFiles>(context, "commit", { oid });
    return { commits: [], head, changes: head?.files ?? [] };
  };
  if (!ref.startsWith(HEADS)) {
    // A tag brings no commits of its own; an annotated one is at the commit it names.
    const now = RefsSql.select(context.sql, ref);
    return alone(now?.oid === after ? (now.peeled ?? after) : after);
  }
  const main = HEADS + context.entity.defaultBranch;
  const base = !isZeroOid(before)
    ? before
    : ref === main
      ? undefined
      : RefsSql.select(context.sql, main)?.oid;
  if (base === undefined) {
    // The repository's first branch: its whole history, newest first.
    const [log, tip] = await Promise.all([
      read<readonly CommitFacts[]>(context, "log", {
        start: [after],
        limit: PUSH_COMMITS,
      }),
      alone(after),
    ]);
    return { ...tip, commits: [...(log ?? [])].reverse() };
  }
  const compared = await read<{
    readonly commits: readonly CommitFacts[];
    readonly files: readonly ChangeFacts[] | null;
  }>(context, "compare", {
    base,
    head: after,
    page: 1,
    perPage: PUSH_COMMITS,
    files: true,
    hl: false,
  });
  const head = compared?.commits.find((c) => c.oid === after);
  if (compared !== null && head !== undefined)
    return { commits: compared.commits, head, changes: compared.files ?? [] };
  // Moved back, past the page, or too far apart to compare: the tip is read by itself.
  const tip = await alone(after);
  if (compared === null)
    return { ...tip, commits: tip.head === null ? [] : [tip.head] };
  return compared.commits.length === 0
    ? tip
    : { ...tip, commits: compared.commits, changes: compared.files ?? [] };
}

// ---- each event's own part ----

/** A pull's head fork: what its names settle. Its own facts are its Repo's, and not read here. */
function forkSide(s: PullShaping, f: ForkNaming) {
  const owner = s.people(f.ownerId);
  return {
    ...repoNamedShape(
      { repoId: f.id, name: f.name },
      {
        origin: s.origin,
        owner,
        cloneUrl: s.origin + "/" + f.owner + "/" + f.name + ".git",
      },
    ),
    // A fork keeps the visibility of what it's a fork of.
    private: s.private ?? true,
    fork: true,
  };
}

/** A pull as GET /pulls/:n has it, with both its sides' repositories. A fork it came from that can't be named any more shows as gone. */
function pullOf(
  access: Repo.ContextAccess,
  number: number,
  action: string | null,
  ev: Events.Val,
): ((s: PullShaping) => ReturnType<typeof pullShape>) | null {
  const { context } = access;
  const stored = PullsSql.select(context.sql, context.entity.repoId, number);
  if (stored === undefined) return null;
  const pull = pullAsOf(MergeQueueOps.pullVal(access, stored), action, ev);
  return (s) =>
    pullShape(
      {
        ...s,
        whole: {
          ownerId: context.entity.ownerId,
          repository: repositoryObject(s, context.entity),
          fork: (f) => forkSide(s, f),
        },
      },
      pull.head.goneAt === null &&
        pull.head.repoId !== s.repo.id &&
        s.forks(pull.head.repoId) === undefined
        ? { ...pull, head: { ...pull.head, goneAt: ev.at } }
        : pull,
    );
}

/** The label, person, milestone, reviewer or reason an action on an issue or a pull is about. */
function detail(
  context: Repo.Context,
  action: string | null,
  p: Payload,
): (s: PullShaping) => Readonly<Record<string, unknown>> {
  const { sql, entity } = context;
  switch (action) {
    case "labeled":
    case "unlabeled": {
      const was = object(p["label"]);
      const name = text(was, "name");
      if (name === undefined) return () => ({});
      const label = IssuesSql.selectLabelByName(sql, entity.repoId, name);
      // Deleted since: what the event kept of it.
      return (s) => ({
        label: label === undefined ? was : labelShape(s, label),
      });
    }
    case "assigned":
    case "unassigned": {
      const id = num(p, "assignee");
      return (s) => (id === undefined ? {} : { assignee: person(s, id) });
    }
    case "milestoned":
    case "demilestoned": {
      const was = object(p["milestone"]);
      const number = num(was, "number");
      const m =
        number === undefined
          ? undefined
          : IssuesSql.selectMilestone(sql, entity.repoId, number);
      return (s) => ({
        milestone: m === undefined ? was : milestoneShape(s, m),
      });
    }
    case "review_requested":
    case "review_request_removed": {
      const reviewer = num(p, "reviewer");
      const team = num(p, "team");
      return (s) => ({
        ...(reviewer === undefined
          ? {}
          : { requested_reviewer: person(s, reviewer) }),
        // Its name is the organization's, which the Repo doesn't keep: GitHub's id alone.
        ...(team === undefined ? {} : { requested_team: { id: team } }),
      });
    }
    case "synchronize":
      return () => ({
        before: text(p, "before") ?? null,
        after: text(p, "after") ?? null,
      });
    case "dequeued":
    case "auto_merge_disabled":
      return () => ({ reason: text(p, "reason") ?? null });
    default:
      return () => ({});
  }
}

/**
 * An edit's old values: its own `changes`, with the body it replaced read from the version it kept
 * (events/words.ts), or the base branch a pull moved from.
 */
function changesIn(sql: SqlStorage, ev: Events.Val): unknown {
  const from = ev.type === "pulls.base_changed" && text(ev.payload, "from");
  return typeof from === "string"
    ? { base: { ref: { from: from.replace(/^refs\/heads\//, "") } } }
    : editIn(sql, ev);
}

function editIn(sql: SqlStorage, ev: Events.Val): unknown {
  const changes = changesOf(ev);
  if (changes?.body === undefined) return changes;
  const from = Words.replacedBody(sql, ev);
  const { body: _, ...rest } = changes;
  return from === undefined ? rest : { ...rest, body: { from } };
}

/** Issue `number`, in the database or a file (≤ 2, the file's people); undefined once it's gone. */
async function issueNumbered(
  context: Repo.Context,
  number: number,
): Promise<Issues.Val | undefined> {
  return (
    IssuesSql.select(context.sql, context.entity.repoId, number) ??
    (await RecordNumbers.issueNumbered(context, number))
  );
}

async function issues(
  access: Repo.ContextAccess,
  ev: Events.Val,
  action: string,
): Promise<Shaped> {
  const { context } = access;
  const was = ev.payload["was"];
  const row =
    action === "deleted" && typeof was === "object" && was !== null
      ? (
          await RecordNumbers.issuesOf(context, [was as RecordSql.NumberedRow])
        )[0]
      : await issueNumbered(context, Number(ev.subject.id));
  if (row === undefined) return () => null;
  // typed and untyped: the type set, or the one taken off, as the event left the issue (by the
  // name the event kept: the held type it names now, or just its name if the org deleted it).
  const named = text(ev.payload, action === "typed" ? "typeName" : "fromName");
  const held =
    named === undefined
      ? undefined
      : IssuesSql.selectHeldType(context.sql, named);
  const typed = action === "typed" || action === "untyped";
  const asOf = issueAsOf(row, action, ev.at);
  const issue: Issues.Val = !typed
    ? asOf
    : { ...asOf, type: action === "typed" ? (held ?? null) : null };
  const more = detail(context, action, ev.payload);
  const type = (s: PullShaping) =>
    !typed || named === undefined
      ? {}
      : {
          type:
            held === undefined
              ? { name: named }
              : issueTypeShape(s.repo.owner, held),
        };
  return (s) => ({
    ...issuesPayload(action, issueShape(s, issue), changesIn(context.sql, ev)),
    ...more(s),
    ...type(s),
  });
}

/**
 * GitHub's `sub_issues`: the parent and the sub-issue whole, each with its repository (this one:
 * a sub-issue is in its parent's). The event is on the parent for sub_issue_* and on the sub-issue
 * for parent_issue_*, with the other's number in `issue`.
 */
async function subIssues(
  access: Repo.ContextAccess,
  ev: Events.Val,
  action: string,
): Promise<Shaped> {
  const { context } = access;
  const here = Number(ev.subject.id);
  const other = num(ev.payload, "issue");
  if (other === undefined) return () => null;
  const onParent = action.startsWith("sub_issue_");
  if (num(ev.payload, "repoId") !== undefined) {
    // The other issue is in another repository: its end of the link, with the other one null. A
    // hook's receiver is this repository's, and may not read that one (access-set).
    const mine = await issueNumbered(context, here);
    if (mine === undefined) return () => null;
    return (s) => {
      const repo = repositoryObject(s, context.entity);
      const it = {
        id: issueId(s.repo.id, mine.number),
        issue: issueShape(s, mine),
        repo,
      };
      const none = { id: null, issue: null, repo: null };
      const [p, c] = onParent ? [it, none] : [none, it];
      return {
        parent_issue_id: p.id,
        parent_issue: p.issue,
        parent_issue_repo: p.repo,
        sub_issue_id: c.id,
        sub_issue: c.issue,
        sub_issue_repo: c.repo,
      };
    };
  }
  const parent = await issueNumbered(context, onParent ? here : other);
  const sub = await issueNumbered(context, onParent ? other : here);
  if (parent === undefined || sub === undefined) return () => null;
  return (s) => {
    const repo = repositoryObject(s, context.entity);
    return {
      parent_issue_id: issueId(s.repo.id, parent.number),
      parent_issue: issueShape(s, parent),
      parent_issue_repo: repo,
      sub_issue_id: issueId(s.repo.id, sub.number),
      sub_issue: issueShape(s, sub),
      sub_issue_repo: repo,
    };
  };
}

/**
 * GitHub's `issue_dependencies`: the blocked issue and its blocker whole. The event is on the blocked
 * issue for blocked_by_*, with the blocker's repository beside it, and on the blocker for blocking_*,
 * with the blocked issue's: this one either way. The other's number is in `issue`.
 */
async function issueDependencies(
  access: Repo.ContextAccess,
  ev: Events.Val,
  action: string,
): Promise<Shaped> {
  const { context } = access;
  const here = Number(ev.subject.id);
  const other = num(ev.payload, "issue");
  if (other === undefined) return () => null;
  const onBlocked = action.startsWith("blocked_by_");
  if (num(ev.payload, "repoId") !== undefined) {
    // The other issue is in another repository: this end, with the other one null (access-set).
    const mine = await issueNumbered(context, here);
    if (mine === undefined) return () => null;
    return (s) => {
      const it = {
        id: issueId(s.repo.id, mine.number),
        issue: issueShape(s, mine),
      };
      const none = { id: null, issue: null };
      const [d, g] = onBlocked ? [it, none] : [none, it];
      return {
        blocked_issue_id: d.id,
        blocked_issue: d.issue,
        blocking_issue_id: g.id,
        blocking_issue: g.issue,
        [onBlocked ? "blocking_issue_repo" : "blocked_issue_repo"]: null,
      };
    };
  }
  const blocked = await issueNumbered(context, onBlocked ? here : other);
  const blocking = await issueNumbered(context, onBlocked ? other : here);
  if (blocked === undefined || blocking === undefined) return () => null;
  return (s) => ({
    blocked_issue_id: issueId(s.repo.id, blocked.number),
    blocked_issue: issueShape(s, blocked),
    blocking_issue_id: issueId(s.repo.id, blocking.number),
    blocking_issue: issueShape(s, blocking),
    [onBlocked ? "blocking_issue_repo" : "blocked_issue_repo"]:
      repositoryObject(s, context.entity),
  });
}

async function issueComment(
  access: Repo.ContextAccess,
  ev: Events.Val,
  action: string | null,
): Promise<Shaped> {
  const { context } = access;
  const { sql, entity } = context;
  const id = Number(ev.subject.id);
  const comment =
    IssuesSql.selectKeptComment(sql, entity.repoId, id) ??
    RecordNumbers.commentNumbered(context, id);
  const issue =
    comment === undefined
      ? undefined
      : await issueNumbered(context, comment.issue);
  if (comment === undefined || issue === undefined) return () => null;
  const mergedAt = issue.isPull
    ? (PullsSql.selectRow(sql, issue.number)?.mergedAt ?? null)
    : null;
  return (s) =>
    issueCommentPayload(
      action,
      commentShape(s, comment),
      issueShape(s, issue, mergedAt),
      changesIn(sql, ev),
    );
}

function pullRequest(
  access: Repo.ContextAccess,
  ev: Events.Val,
  action: string,
): Shaped {
  const number = Number(ev.subject.id);
  const pull = pullOf(access, number, action, ev);
  if (pull === null) return () => null;
  const more = detail(access.context, action, ev.payload);
  return (s) => ({
    ...pullRequestPayload(
      action,
      number,
      pull(s),
      changesIn(access.context.sql, ev),
    ),
    ...more(s),
  });
}

const VERDICTS: readonly Pulls.ReviewVal["state"][] = [
  "COMMENTED",
  "APPROVED",
  "CHANGES_REQUESTED",
];

function review(
  access: Repo.ContextAccess,
  ev: Events.Val,
  action: string,
): Shaped {
  const { sql, entity } = access.context;
  // A dismissal is recorded on the pull, naming the review; the rest are the review's own.
  const dismissed = ev.subject.kind === "pull";
  const number = dismissed ? Number(ev.subject.id) : num(ev.payload, "pull");
  const id = dismissed ? num(ev.payload, "reviewId") : Number(ev.subject.id);
  if (number === undefined || id === undefined) return () => null;
  const found = PullsSql.selectReview(sql, entity.repoId, number, id);
  const pull = pullOf(access, number, null, ev);
  if (found === undefined || pull === null) return () => null;
  const submitted = VERDICTS.find(
    (v) => action === "submitted" && v === ev.payload["state"],
  );
  const changes = changesIn(sql, ev);
  return (s) => {
    const shape = reviewShape(s, {
      ...found,
      state: submitted ?? found.state,
    });
    return {
      ...pullRequestReviewPayload(
        action,
        // GitHub's webhooks write a review's state in lower case; its REST API doesn't.
        { ...shape, state: shape.state.toLowerCase() },
        pull(s),
      ),
      ...(changes === undefined ? {} : { changes }),
    };
  };
}

function reviewComment(
  access: Repo.ContextAccess,
  ev: Events.Val,
  action: string | null,
): Shaped {
  const { sql, entity } = access.context;
  const comment = PullsSql.selectKeptReviewComment(
    sql,
    entity.repoId,
    Number(ev.subject.id),
  );
  const pull =
    comment === undefined ? null : pullOf(access, comment.pull, null, ev);
  if (comment === undefined || pull === null) return () => null;
  return (s) =>
    reviewCommentPayload(
      action,
      reviewCommentShape(s, comment),
      pull(s),
      changesIn(sql, ev),
    );
}

/** A resolved thread's comments, as GitHub sends them with it: at most this many, the first. */
const THREAD_COMMENTS = 100;
const THREAD_BYTES = 1 << 20;

function reviewThread(access: Repo.ContextAccess, ev: Events.Val): Shaped {
  const { sql, entity } = access.context;
  const root = Number(ev.subject.id);
  const number = num(ev.payload, "pull");
  if (number === undefined) return () => null;
  const [thread] = PullsSql.selectThreads(
    sql,
    entity.repoId,
    number,
    root - 1,
    1,
    THREAD_COMMENTS,
    THREAD_BYTES,
  ).items;
  const pull = pullOf(access, number, null, ev);
  if (thread === undefined || thread.threadId !== root || pull === null)
    return () => null;
  const resolved =
    ev.type === "pulls.thread_resolved" && ev.actor !== null
      ? { at: ev.at, by: ev.actor }
      : null;
  return (s) => ({
    thread: threadShape(s, { ...thread, resolved }),
    pull_request: pull(s),
  });
}

/** A release deleted since its event, whose rows are gone: as the event kept it (releases-ops.ts releaseEvent). */
function deletedRelease(
  repoId: number,
  ev: Events.Val,
): Releases.Val | undefined {
  const was = object(ev.payload["was"]);
  const tag = text(ev.payload, "tag");
  const target = text(was, "target");
  const authorId = num(was, "authorId");
  const createdAt = num(was, "createdAt");
  if (
    tag === undefined ||
    target === undefined ||
    authorId === undefined ||
    createdAt === undefined
  )
    return undefined;
  return {
    repoId,
    releaseId: Number(ev.subject.id),
    tag,
    target,
    name: text(was, "name") ?? null,
    body: null,
    draft: was["draft"] === true,
    prerelease: was["prerelease"] === true,
    author: { accountId: authorId, ownerId: null },
    assets: [],
    createdAt,
    publishedAt: num(was, "publishedAt") ?? null,
    neverLatest: false,
    version: "0",
  };
}

function release(
  access: Repo.ContextAccess,
  ev: Events.Val,
  action: string,
): Shaped {
  const { sql, entity } = access.context;
  const r =
    ReleasesSql.select(
      sql,
      { kind: "id", releaseId: Number(ev.subject.id) },
      false,
    ) ?? deletedRelease(entity.repoId, ev);
  const changes = action === "edited" ? changesOf(ev) : undefined;
  return (s) =>
    r === undefined ? null : releasePayload(s, action, r, changes);
}

/** The open pulls whose head is `oid`, of this repository's own branches (GitHub's lists too). */
function pullsAt(context: Repo.Context, oid: Repo.Oid): PullAtFacts[] {
  const { sql, entity } = context;
  return PullsSql.selectOpenAtHead(sql, oid, AT_COMMIT).flatMap((number) => {
    const p = PullsSql.selectRow(sql, number);
    return p === undefined || p.headRepoId !== entity.repoId
      ? []
      : [
          {
            number,
            head: { ref: p.headRef, oid: p.headOid },
            base: { ref: p.baseRef, oid: p.baseOid },
          },
        ];
  });
}

/** This repository as a run's body has it: its names, links and description. */
function runRepository(s: PullShaping, r: Repo.Val) {
  const whole = repositoryObject(s, r);
  return {
    ...repoNamedShape(r, {
      origin: s.origin,
      owner: s.people(r.ownerId),
      cloneUrl: whole.clone_url,
    }),
    private: whole.private,
    description: whole.description,
    fork: whole.fork,
  };
}

async function workflowRun(
  access: Repo.ContextAccess,
  ev: Events.Val,
): Promise<Shaped> {
  const { context } = access;
  const { sql, entity } = context;
  const run = CiRunsSql.selectRun(sql, entity.repoId, Number(ev.subject.id));
  if (run === undefined) return () => null;
  const workflow =
    CiRunsSql.selectWorkflow(sql, entity.repoId, run.workflowId) ?? null;
  const pulls = pullsAt(context, run.headOid);
  const commit = await commitOf(context, run.headOid);
  const was = { ...run, ...progressAsOf(ev.payload) };
  return (s) => {
    const body = workflowRunPayload(s, was, workflow, { commit, pulls });
    const repository = runRepository(s, entity);
    return {
      ...body,
      workflow_run: {
        ...body.workflow_run,
        repository,
        head_repository: repository,
      },
    };
  };
}

async function checkSuite(
  access: Repo.ContextAccess,
  ev: Events.Val,
): Promise<Shaped> {
  const { context } = access;
  const { sql, entity } = context;
  const suite = CiSql.selectSuite(sql, entity.repoId, Number(ev.subject.id));
  if (suite === undefined) return () => null;
  const pulls = pullsAt(context, suite.headOid);
  const commit = await commitOf(context, suite.headOid);
  const was = { ...suite, ...progressAsOf(ev.payload) };
  return (s) => checkSuitePayload(s, was, { commit, pulls });
}

function checkRun(access: Repo.ContextAccess, ev: Events.Val): Shaped {
  const { context } = access;
  const { sql, entity } = context;
  const check = CiSql.selectCheck(sql, entity.repoId, Number(ev.subject.id));
  if (check === undefined) return () => null;
  const suite = CiSql.selectSuite(sql, entity.repoId, check.suiteId) ?? null;
  const pulls = pullsAt(context, check.headOid);
  const was = checkAsOf(check, ev.payload);
  return (s) => checkRunPayload(s, was, suite, pulls);
}

function workflowJob(access: Repo.ContextAccess, ev: Events.Val): Shaped {
  const { sql, entity } = access.context;
  const job = CiRunsSql.selectJob(sql, entity.repoId, Number(ev.subject.id));
  if (job === undefined) return () => null;
  const was = checkAsOf(job, ev.payload);
  return (s) => workflowJobPayload(s, was);
}

async function commitStatus(
  access: Repo.ContextAccess,
  ev: Events.Val,
): Promise<Shaped> {
  const { context } = access;
  const { sql, entity } = context;
  const status = CiSql.selectStatus(sql, entity.repoId, Number(ev.subject.id));
  if (status === undefined) return () => null;
  const rules = ProtectionSql.list(sql);
  const branches = RefsSql.branchesAt(sql, status.oid, AT_COMMIT).map(
    (name) => ({ name, protected: mostSpecific(name, rules) !== null }),
  );
  const commit = await commitOf(context, status.oid);
  return (s) => statusPayload(s, status, commit, branches);
}

async function push(
  access: Repo.ContextAccess,
  ev: Events.Val,
): Promise<Shaped> {
  const { context } = access;
  const ref = text(ev.payload, "ref") ?? ev.subject.id;
  const before = text(ev.payload, "old");
  const after = text(ev.payload, "new");
  if (before === undefined || after === undefined) return () => null;
  const brought = await pushed(context, ref, before, after);
  return (s) => ({
    ...pushPayload(s, {
      ref,
      before,
      after,
      forced: ev.payload["forced"] === true,
      pusher: ev.actor?.accountId ?? null,
      ...brought,
    }),
    // Ours: why the ref moved (a push, a merge, a release's tag).
    reason: text(ev.payload, "reason") ?? null,
    provenance: pushProvenance(s, ev),
  });
}

/**
 * Ours (provenance.md, "Where it shows"): who pushed, for whom, and the agent's chain up to a
 * person, by id as the push recorded them; the push option's session; and the new commits'
 * trailer sessions (≤20, then `sessions_truncated`). Null when nobody is known to have pushed.
 */
function pushProvenance(s: PullShaping, ev: Events.Val) {
  if (ev.actor === null) return null;
  const by = s.people(ev.actor.accountId);
  const agent = ev.payload["kind"] === "agent" || by.type === "Bot";
  const owner =
    agent && ev.actor.ownerId !== null ? s.people(ev.actor.ownerId) : null;
  const chain = ev.payload["chain"];
  const sessions = ev.payload["sessions"];
  return {
    pushed_by: {
      login: by.login,
      id: by.id,
      type: by.type,
      kind: agent ? "agent" : "user",
    },
    on_behalf_of: owner === null ? null : { login: owner.login, id: owner.id },
    chain: (chain instanceof Array ? chain : []).flatMap((id) => {
      if (typeof id !== "number") return [];
      const a = s.people(id);
      return [{ login: a.login, id: a.id, type: a.type }];
    }),
    session: text(ev.payload, "session") ?? null,
    sessions: (sessions instanceof Array ? sessions : []).filter(
      (u): u is string => typeof u === "string",
    ),
    sessions_truncated: ev.payload["sessionsTruncated"] === true,
  };
}

/** Ours: `session_attached`, the session and the commits it was attached to (≤ the API's 100). */
function provenanceAttached(ev: Events.Val) {
  const session = text(ev.payload, "session");
  const commits = ev.payload["commits"];
  if (session === undefined || !(commits instanceof Array)) return null;
  return {
    session,
    commits: commits.filter((c): c is string => typeof c === "string"),
  };
}

/** Ours: `spent`, the agent whose budget's it is and the issue that was being worked on. Never an amount. */
function budgetSpent(ev: Events.Val): Shaped {
  return (s) => {
    const { login, id, type } = s.people(Number(ev.subject.id));
    return {
      budget: { login, id, type },
      issue: {
        number: num(ev.payload, "issue") ?? null,
        path: text(ev.payload, "path") ?? null,
        title: text(ev.payload, "title") ?? null,
      },
    };
  };
}

/** Who was added, changed or removed, and the role that changed. */
function member(ev: Events.Val, action: string): Shaped {
  const { from, to } = ev.payload;
  return (s) =>
    memberPayload(action, person(s, Number(ev.subject.id)), {
      from: isRole(from) ? from : null,
      to: isRole(to) ? to : null,
    });
}

function repository(
  access: Repo.ContextAccess,
  ev: Events.Val,
  action: string,
): Shaped {
  const was = text(ev.payload, "renamedFrom");
  const from = num(ev.payload, "from");
  const name = was === undefined ? {} : { repository: { name: { from: was } } };
  if (action === "renamed") return () => ({ changes: name });
  if (action !== "transferred" || from === undefined) return () => ({});
  return (s) => {
    const owner = person(s, from);
    return {
      changes: {
        ...name,
        owner: {
          from:
            owner.type === "Organization"
              ? { organization: owner }
              : { user: owner },
        },
      },
    };
  };
}

function fork(access: Repo.ContextAccess, ev: Events.Val): Shaped {
  const id = num(ev.payload, "forkId");
  const ownerId = num(ev.payload, "ownerId");
  const name = text(ev.payload, "name");
  if (id === undefined || ownerId === undefined || name === undefined)
    return () => null;
  // A fork is made as visible as what it's a fork of (forks-ops.ts snapshot), with its default
  // branch: every branch it's given, or that one alone (default_branch_only).
  const { visibility, defaultBranch } = access.context.entity;
  return (s) => {
    const owner = s.people(ownerId);
    return {
      forkee: {
        ...repoMinimalShape(
          { repoId: id, name, visibility },
          {
            origin: s.origin,
            owner,
            cloneUrl: s.origin + "/" + owner.login + "/" + name + ".git",
          },
        ),
        fork: true,
        default_branch: defaultBranch.replace(/^refs\/heads\//, ""),
      },
    };
  };
}

/** A label, named as its event left it: a deleted one's row stays until it's purged. */
function label(
  access: Repo.ContextAccess,
  ev: Events.Val,
  action: string,
): Shaped {
  const { sql, entity } = access.context;
  const row = IssuesSql.selectLabelRow(sql, Number(ev.subject.id));
  if (row === undefined) return () => null;
  const l = IssuesSql.fromLabelRow(entity.repoId, row);
  const name = text(ev.payload, "name") ?? l.name;
  return (s) =>
    labelPayload(
      action,
      labelShape(s, { ...l, name }),
      action === "edited" ? (changesOf(ev) ?? {}) : undefined,
    );
}

/** A milestone, titled, and open or closed, as its event left it. */
function milestone(
  access: Repo.ContextAccess,
  ev: Events.Val,
  action: string,
): Shaped {
  const { sql, entity } = access.context;
  const row = IssuesSql.selectMilestoneRow(sql, Number(ev.subject.id));
  if (row === undefined) return () => null;
  const m = IssuesSql.fromMilestoneRow(entity.repoId, row);
  const title = text(ev.payload, "title") ?? m.title;
  const stood =
    action === "closed"
      ? { state: "closed" as const, closedAt: m.closedAt ?? ev.at }
      : action === "opened"
        ? { state: "open" as const, closedAt: null }
        : {};
  return (s) =>
    milestonePayload(
      action,
      milestoneShape(s, { ...m, title, ...stood }),
      action === "edited" ? (changesOf(ev) ?? {}) : undefined,
    );
}

/** A rule as protection-ops.ts records it in its event (settingsOf); undefined for any other shape. */
function eventRule(
  v: Events.Json | undefined,
): ProtectionEventRule | undefined {
  if (typeof v !== "object" || v === null || v instanceof Array)
    return undefined;
  const p = object(v);
  const flag = (key: string): boolean | undefined =>
    typeof p[key] === "boolean" ? p[key] : undefined;
  const strings = (w: Events.Json | undefined): string[] | undefined =>
    w instanceof Array && w.every((x) => typeof x === "string")
      ? w.filter((x) => typeof x === "string")
      : undefined;
  const r = p["reviews"] === null ? null : object(p["reviews"]);
  const c = p["checks"] === null ? null : object(p["checks"]);
  const reviews =
    r === null
      ? null
      : typeof r["count"] === "number" &&
          typeof r["dismissStale"] === "boolean" &&
          typeof r["lastPush"] === "boolean" &&
          typeof r["codeOwners"] === "boolean"
        ? {
            count: r["count"],
            dismissStale: r["dismissStale"],
            lastPush: r["lastPush"],
            codeOwners: r["codeOwners"],
          }
        : undefined;
  const contexts = c === null ? undefined : strings(c["contexts"]);
  const runner = c === null ? undefined : strings(c["runner"]);
  const checks =
    c === null
      ? null
      : typeof c["strict"] === "boolean" &&
          contexts !== undefined &&
          runner !== undefined
        ? { strict: c["strict"], contexts, runner }
        : undefined;
  const enforceAdmins = flag("enforceAdmins");
  const linearHistory = flag("linearHistory");
  const forcePushes = flag("forcePushes");
  const deletions = flag("deletions");
  const lock = flag("lock");
  const conversationResolution = flag("conversationResolution");
  const mergeQueue = flag("mergeQueue");
  if (
    reviews === undefined ||
    checks === undefined ||
    enforceAdmins === undefined ||
    linearHistory === undefined ||
    forcePushes === undefined ||
    deletions === undefined ||
    lock === undefined ||
    conversationResolution === undefined ||
    mergeQueue === undefined
  )
    return undefined;
  return {
    reviews,
    checks,
    enforceAdmins,
    linearHistory,
    forcePushes,
    deletions,
    lock,
    conversationResolution,
    mergeQueue,
  };
}

/** A branch protection rule, whole from its event (protection-ops.ts record): a deleted one has no row. */
function protection(
  access: Repo.ContextAccess,
  ev: Events.Val,
  action: string,
): Shaped {
  const id = num(ev.payload, "id");
  const rule = eventRule(ev.payload["rule"]);
  // Recorded before events kept the rule.
  if (id === undefined || rule === undefined) return () => null;
  const facts = {
    id,
    repoId: access.context.entity.repoId,
    pattern: ev.subject.id,
    rule,
    was: eventRule(ev.payload["was"]) ?? null,
    at: ev.at,
  };
  return () => protectionPayload(action, facts);
}

async function shapedOf(
  access: Repo.ContextAccess,
  ev: Events.Val,
  w: WebhookEvent,
): Promise<Shaped> {
  const { context } = access;
  const action = w.action ?? "";
  const ref = text(ev.payload, "ref") ?? ev.subject.id;
  switch (w.event) {
    case "push":
      return push(access, ev);
    case "create":
      return () => createPayload(ref, context.entity);
    case "delete":
      return () => deletePayload(ref);
    case "issues":
      return issues(access, ev, action);
    case "sub_issues":
      return subIssues(access, ev, action);
    case "issue_dependencies":
      return issueDependencies(access, ev, action);
    case "issue_comment":
      return issueComment(access, ev, w.action);
    case "pull_request":
      return pullRequest(access, ev, action);
    case "pull_request_review":
      return review(access, ev, action);
    case "pull_request_review_comment":
      return reviewComment(access, ev, w.action);
    case "pull_request_review_thread":
      return reviewThread(access, ev);
    case "release":
      return release(access, ev, action);
    case "workflow_run":
      return workflowRun(access, ev);
    case "workflow_job":
      return workflowJob(access, ev);
    case "check_suite":
      return checkSuite(access, ev);
    case "check_run":
      return checkRun(access, ev);
    case "status":
      return commitStatus(access, ev);
    case "fork":
      return fork(access, ev);
    case "repository":
      return repository(access, ev, action);
    case "label":
      return label(access, ev, action);
    case "milestone":
      return milestone(access, ev, action);
    case "branch_protection_rule":
      return protection(access, ev, action);
    case "member":
      return member(ev, action);
    case "provenance":
      return () => provenanceAttached(ev);
    case "budget":
      return budgetSpent(ev);
    default:
      return () => null;
  }
}

// ---- names ----

/**
 * `make`'s body, with everyone and every fork it names named in one directory batch. The first
 * pass only records what's asked for. It answers every account as a Bot, the kind whose shape asks
 * for one more account than the others (its owner). 1 subrequest.
 */
async function withNames<T>(
  context: Repo.Context,
  make: (s: PullShaping) => T,
): Promise<T> {
  const { entity } = context;
  const origin = context.env.PUBLIC_ORIGIN.replace(/\/+$/, "");
  const isPrivate = entity.visibility !== "public";
  const ids = new Set([entity.ownerId]);
  const forkIds = new Set<number>();
  make({
    origin,
    repo: { id: entity.repoId, owner: "", name: entity.name },
    private: isPrivate,
    people: (id) => {
      ids.add(id);
      return { id, login: "ghost", type: "Bot" };
    },
    forks: (id): ForkNaming => {
      forkIds.add(id);
      return { id, owner: "", name: "", ownerId: entity.ownerId };
    },
  });
  const named = await context.ports.webhooks.names([...ids], [...forkIds]);
  const people: PullShaping["people"] = (id) =>
    named.people.get(id) ?? { id, login: "ghost", type: "User" };
  return make({
    origin,
    repo: {
      id: entity.repoId,
      owner: people(entity.ownerId).login,
      name: entity.name,
    },
    private: isPrivate,
    people,
    forks: (id) => named.forks.get(id),
  });
}

/**
 * The body of `w` for `ev` (`facts`: the event as github-shapes reads it). 1 subrequest, the names,
 * and at most 2 more for an issue file's people;
 * and for an event whose payload carries commits, the engine's: a push at most PUSH_READS, a run, a
 * suite or a status 1.
 */
async function eventBody(
  access: Repo.ContextAccess,
  ev: Events.Val,
  facts: EventFacts,
  w: WebhookEvent,
): Promise<Record<string, unknown>> {
  const { context } = access;
  const shaped = await shapedOf(access, ev, w);
  return withNames(context, (s) =>
    deliveryBody(s, facts, w, context.entity, shaped(s)),
  );
}

export { PUSH_READS, PUSH_COMMITS, eventBody, withNames };
