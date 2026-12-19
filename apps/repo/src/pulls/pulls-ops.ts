// The pulls aspect's ops: opening pull requests, moving their heads, reviewers, reviews (pending
// ones too), review comments and threads, merge bookkeeping, waiting-on, and undo. Ported from the
// gateway's pulls/store.ts, pending.ts and threads.ts; the behavior, not the structure.
//
// As in issues-ops (see its header for the reason), each op is one transactionSync and takes the
// route's can() answer as `Issues.Acting`. A pull request's issue part is edited through
// IssuesOps.applyIssueEdit and IssuesOps.setState inside the same transaction.
import * as ActsSql from "../acts/acts-sql.ts";
import * as Acts from "../acts/acts.ts";
import {
  readVersion,
  recordVersion,
  RESTORE_WINDOW_MS,
  sweepVersions,
} from "@githost/lib/versions";
import type { SqlStorage } from "@cloudflare/workers-types";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as StoredSql from "../stored/stored-sql.ts";
import * as DecisionsSql from "../decisions/decisions-sql.ts";
import type * as Events from "../events/events.ts";
import type * as Issues from "../issues/issues.ts";
import * as IssuesOps from "../issues/issues-ops.ts";
import * as IssuesXref from "../issues/issues-xref.ts";
import { MENTIONS_MAX } from "../issues/issues-parse.ts";
import * as IssuesReach from "../issues/issues-reach.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import { isAgentId } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import { recorded } from "../repo/acting.ts";
import { matchesAny } from "../repo/patterns.ts";
import type * as Notify from "../notify/notify.ts";
import type * as Repo from "../repo/repo.ts";
import * as ProvenanceSql from "../provenance/provenance-sql.ts";
import * as Pulls from "./pulls.ts";
import * as PullsChecks from "./pulls-checks.ts";
import * as OverlapsOps from "../overlaps/overlaps-ops.ts";
import * as PullsSql from "./pulls-sql.ts";
import * as ReplicationOps from "../replication/replication-ops.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import * as Reach from "../tenant/reach/reach.ts";

/** Rows a sweep step purges per table: a bounded page. */
const SWEEP_PAGE = 100;
/** Comments a thread read returns. */
const THREAD_COMMENTS = 100;

function notFound(what: string): never {
  throw new HttpError({ status: 404, type: "not-found", message: what });
}

function forbidden(message: string): never {
  throw new HttpError({ status: 403, type: "forbidden", message });
}

function invalid(message: string): never {
  throw new HttpError({ status: 422, type: "validation", message });
}

function conflict(message: string): never {
  throw new HttpError({ status: 409, type: "conflict", message });
}

function mustPullRow(
  access: Repo.ContextAccess,
  number: number,
): PullsSql.PullRow {
  return (
    PullsSql.selectRow(access.context.sql, number) ??
    notFound("pull request " + String(number) + " not found")
  );
}

function mustIssueRow(
  access: Repo.ContextAccess,
  number: number,
): IssuesSql.IssueRow {
  return (
    IssuesSql.selectRow(access.context.sql, number) ??
    notFound("pull request " + String(number) + " not found")
  );
}

function mustPull(access: Repo.ContextAccess, number: number): Pulls.Stored {
  return (
    PullsSql.select(access.context.sql, access.context.entity.repoId, number) ??
    notFound("pull request " + String(number) + " not found")
  );
}

function pullSubject(number: number): Events.Subject {
  return { kind: "pull", id: String(number) };
}

/** Keep `prior` as a version in pulls_versions, in the caller's transaction. */
function keep(
  access: Repo.ContextAccess,
  acting: Issues.Acting | null,
  thingId: string,
  prior: unknown,
  reason: string,
  now: number,
): number {
  const kept = recordVersion(access.context.sql, PullsSql.VERSIONS_TABLE, {
    thingId,
    prior: JSON.stringify(prior),
    actor: acting?.actor.accountId,
    reason,
    at: now,
  });
  // The repository's stored bytes count kept versions, in this same transaction.
  StoredSql.addStoredBytes(access.context.sql, kept.bytes);
  // A kept version (and the tombstone beside it) is due at the window's end: arm the sweep.
  const due = now + RESTORE_WINDOW_MS;
  if (PullsSql.armSweep(access.context.sql, due))
    QueueSql.enqueue(
      access.context.sql,
      { type: "pulls/sweep" },
      { priority: Queue.PRIORITY_BACKGROUND, scheduled: due },
    );
  return kept.version;
}

/** A timeline event on the pull's issue part, and its Repo event. */
function happened(
  access: Repo.ContextAccess,
  acting: Issues.Acting | null,
  number: number,
  data: Issues.EventData,
  type: Events.Type,
  now: number,
): void {
  IssuesSql.insertEvent(
    access.context.sql,
    number,
    acting?.actor ?? null,
    data,
    now,
  );
  IssuesOps.emit(access, acting, type, pullSubject(number), { ...data }, now);
}

/** Bump the issue part's updated_at and version: every change to a pull moves it. */
function touch(access: Repo.ContextAccess, number: number, now: number): void {
  IssuesSql.update(access.context.sql, { number, updatedAt: now });
}

// ---- waiting on ----

/** What the merge gate knows that waiting-on depends on: required checks at the head. */
interface WaitingFacts {
  readonly requiredChecksFailing: boolean;
}

/**
 * Whose move it is. The one place this is decided (the gateway's waitingOn, ported): a closed pull
 * waits on nobody; a draft, a failing required check or a conflict on its author; an approved one
 * on a merger (its approvers); otherwise turn-taking: whoever spoke last waits on the other side.
 * The author speaks by pushing or commenting, others by commenting or reviewing; an author's reply
 * hands it back even after a change request.
 */
function waitingOn(
  access: Repo.ContextAccess,
  number: number,
  facts: WaitingFacts,
): Pulls.WaitingOn {
  const { sql } = access.context;
  const pull = mustPullRow(access, number);
  const issue = mustIssueRow(access, number);
  const author = issue.authorId;
  if (issue.state === "closed" || pull.mergedAt !== null)
    return { kind: "nobody", accounts: [] };
  if (pull.draft !== 0 || facts.requiredChecksFailing)
    return { kind: "author", accounts: [author] };
  const conflicted =
    pull.factsHead === pull.headOid && pull.mergeable === "conflicting";
  if (pull.decision === "approved") {
    if (conflicted) return { kind: "author", accounts: [author] };
    const approvers = PullsSql.selectStanding(sql, number, pull.revision)
      .filter((r) => r.state === "APPROVED")
      .map((r) => r.authorId);
    return {
      kind: "merger",
      accounts: [...new Set(approvers)].sort((a, b) => a - b),
    };
  }
  if (conflicted) return { kind: "author", accounts: [author] };
  const lastOther = (before: number): number =>
    Math.max(
      PullsSql.selectLastSpoke(sql, number, author, true, before),
      IssuesSql.selectLastCommentAt(sql, number, author, true, before),
    );
  const lastAuthor = (before: number): number =>
    Math.max(
      PullsSql.selectLastSpoke(sql, number, author, false, before),
      IssuesSql.selectLastCommentAt(sql, number, author, false, before),
      PullsSql.selectLastPushAt(sql, number, before),
    );
  const other = lastOther(Number.MAX_SAFE_INTEGER);
  if (other > 0 && other >= lastAuthor(Number.MAX_SAFE_INTEGER))
    return { kind: "author", accounts: [author] };
  if (pull.decision === "changes_requested" && other === 0)
    return { kind: "author", accounts: [author] };
  // The author answered (or nobody has spoken): the reviewers of the last round, and anyone requested.
  const since = other > 0 ? lastAuthor(other) : 0;
  const accounts = new Set<number>([
    ...PullsSql.selectReviewers(sql, number).accounts,
    ...PullsSql.selectSpeakers(sql, number, author, since, other),
    ...IssuesSql.selectCommenters(sql, number, author, since, other),
  ]);
  return { kind: "reviewers", accounts: [...accounts].sort((a, b) => a - b) };
}

/**
 * When a turn (a comment, a review, a line comment, a push) happens: the clock, or one past the
 * pull's latest turn. waitingOn orders turns by `at`, and the clock doesn't move during a request's
 * synchronous work, so an agent's reply in the same millisecond as the review it answers would tie
 * with it and leave the pull waiting on its author. Strictly increasing per pull, without a column.
 */
function turnAt(
  access: Repo.ContextAccess,
  number: number,
  clock: number,
): number {
  const { sql } = access.context;
  const author = mustIssueRow(access, number).authorId;
  const latest = Math.max(
    PullsSql.selectLastSpoke(
      sql,
      number,
      author,
      true,
      Number.MAX_SAFE_INTEGER,
    ),
    PullsSql.selectLastSpoke(
      sql,
      number,
      author,
      false,
      Number.MAX_SAFE_INTEGER,
    ),
    IssuesSql.selectLastCommentAt(
      sql,
      number,
      author,
      true,
      Number.MAX_SAFE_INTEGER,
    ),
    IssuesSql.selectLastCommentAt(
      sql,
      number,
      author,
      false,
      Number.MAX_SAFE_INTEGER,
    ),
    PullsSql.selectLastPushAt(sql, number, Number.MAX_SAFE_INTEGER),
  );
  return Math.max(clock, latest + 1);
}

/**
 * Store the pull's waiting-on, if it changed; whether it did. Called by every op that can change
 * it, mostly after it recorded its event, whose Tenant entry was translated then, with the old
 * waiting-on: so a change sends the entry again, as it stands now (a comment that hands the turn
 * to the author moves the review out of the front page's Open questions).
 */
function refreshWaiting(access: Repo.ContextAccess, number: number): boolean {
  const row = mustPullRow(access, number);
  const next = waitingOn(access, number, {
    requiredChecksFailing:
      PullsChecks.failingRequired(access.context.sql, row).length > 0,
  });
  if (JSON.stringify(next) === row.waitingOn) return false;
  PullsSql.update(access.context.sql, { number, waitingOn: next });
  ReplicationOps.recordReview(access.context, number, Date.now());
  return true;
}

/** The most open pulls at one head whose waiting-on a check's change refreshes. */
const WAITING_AT_HEAD = 100;

/**
 * A check or status changed at `head` (MergeOps.checksChanged, in the ci aspect's transaction):
 * the open pulls there may now wait on their author for a failing required check, or no longer,
 * and the Tenant's review lists hear it.
 */
function checksChanged(
  access: Repo.ContextAccess,
  head: Repo.Oid,
  now: number,
): void {
  for (const n of PullsSql.selectOpenAtHead(
    access.context.sql,
    head,
    WAITING_AT_HEAD,
  ))
    // No pull event records this change, so its Tenant entry is sent here: the failing required
    // checks it names may change without whose move it is (refreshWaiting sends it when that moves).
    if (!refreshWaiting(access, n))
      ReplicationOps.recordReview(access.context, n, now);
}

// ---- opening and editing ----

interface PullOpen {
  readonly create: Pulls.Create;
  readonly mentions: readonly Repo.AccountId[];
  /** The members of the teams the body mentions (NotifyTeams.expand). */
  readonly teamMentions?: Notify.TeamMentions | undefined;
}

/**
 * A branch's tip as POST /pulls names it: this repository's ref read now (409 when a given oid
 * no longer matches it), or a fork's head, which must carry its oid (it lives in the fork's object).
 */
function tipOf(
  sql: SqlStorage,
  here: number,
  asked: Pulls.BranchAsked,
  side: "head" | "base",
): Pulls.Branch {
  const tip =
    asked.repoId === here
      ? RefsSql.select(sql, "refs/heads/" + asked.ref)
      : undefined;
  if (asked.oid === undefined) {
    if (asked.repoId !== here)
      invalid(side + ".oid is required for a branch of another repository");
    if (tip === undefined)
      invalid(side + " branch " + asked.ref + " doesn't exist");
    return { ref: asked.ref, oid: tip.oid, repoId: here };
  }
  // An oid given for a branch here is what the caller saw: if a push moved it since, say so
  // rather than open the pull on a stale tip. (A given oid with no ref here is taken as given,
  // as before refs shared the object; the push path is what moves it.)
  if (tip !== undefined && tip.oid !== asked.oid)
    conflict(side + " " + asked.ref + " moved: it's at " + tip.oid + " now");
  return { ref: asked.ref, oid: asked.oid, repoId: asked.repoId };
}

/** POST /pulls: the issue part (its number from the one sequence), the pull, its first revision. */
function openPull(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  open: PullOpen,
  now: number,
): Pulls.Stored {
  const { context } = access;
  const { create } = open;
  const title = IssuesOps.checkTitle(create.title);
  const body = IssuesOps.checkBody(create.body ?? "");
  const here = context.entity.repoId;
  if (create.base.repoId !== here)
    invalid("base must be a branch of this repository");
  if (create.head.repoId === here && create.head.ref === create.base.ref)
    invalid("head and base are the same branch");
  return context.storage.transactionSync(() => {
    const { sql } = context;
    const head = tipOf(sql, here, create.head, "head");
    const base = tipOf(sql, here, create.base, "base");
    if (head.oid === base.oid)
      invalid("no commits between " + base.ref + " and " + head.ref);
    const tracking = PullsSql.selectOpenPullsWithHead(
      sql,
      head.repoId,
      head.ref,
      Pulls.MAX_TRACKING + 1,
    );
    for (const n of tracking)
      if (PullsSql.selectRow(sql, n)?.baseRef === base.ref)
        invalid("a pull request already exists for " + head.ref);
    if (tracking.length >= Pulls.MAX_TRACKING)
      invalid(
        "a branch heads at most " +
          String(Pulls.MAX_TRACKING) +
          " open pull requests",
      );
    const number = insertOpened(
      access,
      acting,
      {
        title,
        body,
        head,
        base,
        draft: create.draft ?? false,
        maintainerCanModify: create.maintainerCanModify ?? false,
        topic: null,
      },
      open.mentions,
      open.teamMentions,
      now,
    );
    return mustPull(access, number);
  });
}

/** A new pull's rows, in the caller's transaction: its issue part, the pull, revision 1, the event. */
interface PullOpened {
  readonly title: string;
  readonly body: string;
  readonly head: Pulls.Branch;
  readonly base: Pulls.Branch;
  readonly draft: boolean;
  readonly maintainerCanModify: boolean;
  /** A proposal's topic; null for a branch's pull. */
  readonly topic: string | null;
}

function insertOpened(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  pull: PullOpened,
  mentions: readonly Repo.AccountId[],
  teamMentions: Notify.TeamMentions | undefined,
  now: number,
): number {
  const { context } = access;
  const { sql } = context;
  const { title, body, head, base, draft } = pull;
  const number = IssuesSql.allocateNumber(sql, "pull", null, now);
  IssuesSql.insert(sql, {
    repoId: context.entity.repoId,
    number,
    title,
    body,
    author: acting.actor,
    isPull: true,
    authorRelation: acting.relation,
    milestone: null,
    createdAt: now,
  });
  IssuesSql.insertMentions(sql, number, mentions);
  IssuesXref.outgoing(
    context,
    acting,
    { number, title, isPull: true },
    body,
    now,
  );
  PullsSql.insert(sql, {
    number,
    head,
    base,
    draft,
    maintainerCanModify: pull.maintainerCanModify,
    topic: pull.topic,
    act: acting.act,
    waitingOn: draft
      ? { kind: "author", accounts: [acting.actor.accountId] }
      : { kind: "reviewers", accounts: [] },
  });
  PullsSql.insertRevision(sql, number, 1, head.oid, base.oid, acting.act, now);
  IssuesOps.emit(
    access,
    acting,
    "pulls.opened",
    pullSubject(number),
    {
      title,
      draft,
      head: pull.topic === null ? head.ref : Pulls.proposalRef(number),
      base: base.ref,
    },
    now,
    mentions,
    teamMentions,
  );
  return number;
}

/**
 * A push to refs/for/<base> with no open proposal of its author's there under its topic: a pull
 * request whose head is the pushed commit and no branch (head ref '', fetched at
 * refs/pull/<n>/head). In the push's transaction; the caller lists it for mergeability
 * (MergeOps.opened). Refused like openPull: a blank or long title, a base that isn't a branch here,
 * or no commits between it and the head.
 */
function openProposal(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  proposal: {
    readonly base: string;
    readonly topic: string;
    readonly head: Repo.Oid;
    readonly title: string;
    readonly body: string;
  },
  now: number,
): number {
  const { context } = access;
  const title = IssuesOps.checkTitle(proposal.title);
  const body = IssuesOps.checkBody(proposal.body);
  const here = context.entity.repoId;
  return context.storage.transactionSync(() => {
    const base = tipOf(
      context.sql,
      here,
      { ref: proposal.base, repoId: here },
      "base",
    );
    if (base.oid === proposal.head)
      invalid("no commits between " + base.ref + " and " + proposal.head);
    return insertOpened(
      access,
      acting,
      {
        title,
        body,
        head: { ref: "", oid: proposal.head, repoId: here },
        base,
        draft: false,
        maintainerCanModify: false,
        topic: proposal.topic,
      },
      [],
      undefined,
      now,
    );
  });
}

interface PullEdit {
  readonly number: number;
  readonly patch: Pulls.Patch;
  readonly mentions: readonly Repo.AccountId[];
  /** The members of the teams it newly mentions (NotifyTeams.expand). */
  readonly teamMentions?: Notify.TeamMentions | undefined;
}

/**
 * Whether `acting` may act on branch `base`, by the branches they're held to: a verdict there, or a
 * push whose auto-merge lands there.
 */
function mayJudge(acting: Issues.Acting, base: string): boolean {
  return acting.act.credential.refs.every((list) =>
    matchesAny("refs/heads/" + base, list),
  );
}

/** A new base: what was approved was another change, so each approval is dismissed, kept as a version. */
function dismissApprovals(
  access: Repo.ContextAccess,
  row: PullsSql.PullRow,
  now: number,
): void {
  const { sql } = access.context;
  for (const r of PullsSql.selectStaleApprovals(
    sql,
    row.number,
    row.revision + 1,
  )) {
    keep(
      access,
      null,
      "review/" + String(r.reviewId),
      { state: r.state, body: r.body },
      "base",
      now,
    );
    PullsSql.updateReview(sql, r.reviewId, "DISMISSED", r.body, now);
  }
  decide(access, row.number);
}

/** 422 for a new base the pull couldn't have been opened into (openPull's rules). */
function mayMoveTo(
  sql: SqlStorage,
  here: number,
  row: PullsSql.PullRow,
  authorId: Repo.AccountId,
  base: Pulls.Branch,
): void {
  if (row.topic === null && row.headRepoId === here && row.headRef === base.ref)
    invalid("head and base are the same branch");
  if (row.headOid === base.oid)
    invalid("no commits between " + base.ref + " and the pull request's head");
  if (row.topic !== null) {
    // A push to refs/for updates its author's newest one with this base and topic: one of two would
    // take the other's commits.
    const open = PullsSql.selectOpenProposal(
      sql,
      authorId,
      base.ref,
      row.topic,
    );
    if (open !== undefined)
      invalid(
        "#" +
          String(open) +
          " is already its author's open proposal into " +
          base.ref +
          (row.topic === "" ? "" : " with the topic " + row.topic),
      );
    return;
  }
  for (const n of PullsSql.selectOpenPullsWithHead(
    sql,
    row.headRepoId,
    row.headRef,
    Pulls.MAX_TRACKING + 1,
  ))
    if (n !== row.number && PullsSql.selectRow(sql, n)?.baseRef === base.ref)
      invalid("a pull request already exists for " + row.headRef);
}

/**
 * PATCH /pulls/:n. Title, body and state through the issue part's rules (the author or triage);
 * base, draft and maintainer edits: the author or write. Prior values are kept as versions.
 */
function editPull(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  edit: PullEdit,
  now: number,
): Pulls.Stored {
  const { context } = access;
  const { patch } = edit;
  return context.storage.transactionSync(() => {
    const row = mustPullRow(access, edit.number);
    const issue = mustIssueRow(access, edit.number);
    const own = acting.actor.accountId === issue.authorId;
    const here = context.entity.repoId;
    // gh sends the base with every edit: the one the pull has already asks for nothing.
    const asked =
      patch.base?.repoId === here && patch.base.ref === row.baseRef
        ? undefined
        : patch.base;
    if (
      (asked !== undefined ||
        patch.draft !== undefined ||
        patch.maintainerCanModify !== undefined) &&
      !own &&
      !IssuesOps.atLeast(acting, "write")
    )
      forbidden("only the author or someone with write access can change this");
    if (
      row.mergedAt !== null &&
      (asked !== undefined || patch.state !== undefined)
    )
      invalid("this pull request is merged");
    // A closed pull keeps its base and its draft state until it's reopened, as main kept them.
    if (
      issue.state !== "open" &&
      (asked !== undefined || patch.draft !== undefined)
    )
      invalid("this pull request is closed: reopen it first");
    // A new base is a branch of this repository, at its tip now (main read it from the refs).
    const base =
      asked === undefined
        ? undefined
        : asked.repoId !== here
          ? invalid("base must be a branch of this repository")
          : tipOf(context.sql, here, { ref: asked.ref, repoId: here }, "base");
    if (base !== undefined)
      mayMoveTo(context.sql, here, row, issue.authorId, base);
    // Reopening's merged and MAX_TRACKING checks are applyIssueEdit's, for every route.
    IssuesOps.applyIssueEdit(
      access,
      acting,
      {
        number: edit.number,
        patch: { title: patch.title, body: patch.body, state: patch.state },
        mentions: edit.mentions,
        teamMentions: edit.teamMentions,
      },
      now,
    );
    if (base !== undefined) {
      keep(
        access,
        acting,
        "pull/" + String(edit.number) + "/base",
        { ref: row.baseRef, oid: row.baseOid },
        "edit",
        now,
      );
      PullsSql.update(context.sql, { number: edit.number, base });
      dismissApprovals(access, row, now);
      happened(
        access,
        acting,
        edit.number,
        { event: "base_ref_changed", from: row.baseRef, to: base.ref },
        "pulls.base_changed",
        now,
      );
    }
    if (patch.draft !== undefined && patch.draft !== (row.draft !== 0)) {
      keep(
        access,
        acting,
        "pull/" + String(edit.number) + "/draft",
        row.draft !== 0,
        "edit",
        now,
      );
      PullsSql.update(context.sql, { number: edit.number, draft: patch.draft });
      happened(
        access,
        acting,
        edit.number,
        { event: patch.draft ? "convert_to_draft" : "ready_for_review" },
        patch.draft ? "pulls.converted_to_draft" : "pulls.ready_for_review",
        now,
      );
    }
    const maintainers =
      patch.maintainerCanModify !== undefined &&
      patch.maintainerCanModify !== (row.maintainerCanModify !== 0);
    if (maintainers)
      PullsSql.update(context.sql, {
        number: edit.number,
        maintainerCanModify: patch.maintainerCanModify,
      });
    // The issue part's edits touch it themselves; an edit that changes nothing doesn't.
    if (
      base !== undefined ||
      maintainers ||
      (patch.draft !== undefined && patch.draft !== (row.draft !== 0))
    )
      touch(access, edit.number, now);
    refreshWaiting(access, edit.number);
    return mustPull(access, edit.number);
  });
}

/** A push moved a pull's head (or its base moved under it). */
interface HeadMove {
  readonly number: number;
  readonly head: Repo.Oid;
  readonly base: Repo.Oid;
  /** The head was rewritten, not fast-forwarded. */
  readonly forced: boolean;
  /** The act that moved it: a CI job's too, which `by` isn't. */
  readonly act: Acts.Def;
  /**
   * It changes files its pusher's credential or grant leaves out, or whose paths weren't read. A
   * proposal's alone: a branch's push of any is refused.
   */
  readonly pastPaths: boolean;
  /**
   * Files whose comments go stale now. A push passes none: it can't read the engine in its
   * transaction, so pulls/outdate reads the pushed paths after it (PullsActor).
   */
  readonly changedPaths: readonly string[];
  /** The base's protection keeps approvals across pushes (dismiss_stale_reviews off). */
  readonly keepApprovals: boolean;
}

/**
 * A new revision: the head moves, comments on changed files are outdated, stale approvals are
 * dismissed (each kept as a version, actor null), and the decision starts over.
 */
function moveHead(
  access: Repo.ContextAccess,
  by: Issues.Acting | null,
  move: HeadMove,
  clock: number,
): void {
  const { context } = access;
  context.storage.transactionSync(() => {
    const now = turnAt(access, move.number, clock);
    const { sql } = context;
    const row = mustPullRow(access, move.number);
    if (row.headOid === move.head && row.baseOid === move.base) return;
    const revision = row.revision + 1;
    PullsSql.insertRevision(
      sql,
      move.number,
      revision,
      move.head,
      move.base,
      move.act,
      now,
    );
    PullsSql.update(sql, {
      number: move.number,
      headOid: move.head,
      base: { ref: row.baseRef, oid: move.base, repoId: context.entity.repoId },
      revision,
      decision: "none",
    });
    PullsSql.outdateComments(sql, move.number, move.changedPaths);
    if (!move.keepApprovals)
      for (const stale of PullsSql.selectStaleApprovals(
        sql,
        move.number,
        revision,
      )) {
        keep(
          access,
          null,
          "review/" + String(stale.reviewId),
          { state: stale.state, body: stale.body },
          "stale",
          now,
        );
        PullsSql.updateReview(
          sql,
          stale.reviewId,
          "DISMISSED",
          stale.body,
          now,
        );
      }
    // The feed's synchronize names the revision the push made ("revision N").
    const pushed = { before: row.headOid, after: move.head };
    const event = move.forced ? "head_ref_force_pushed" : "head_ref_pushed";
    // The timeline's row. A head that stays put (only the base moved) has none.
    if (row.headOid !== move.head)
      IssuesSql.insertEvent(
        sql,
        move.number,
        by?.actor ?? null,
        { event, ...pushed },
        now,
      );
    if (move.forced && row.headOid !== move.head)
      IssuesOps.emit(
        access,
        by,
        "pulls.synchronized",
        pullSubject(move.number),
        { event, ...pushed, revision },
        now,
      );
    else
      IssuesOps.emit(
        access,
        by,
        "pulls.synchronized",
        pullSubject(move.number),
        { ...pushed, revision },
        now,
      );
    touch(access, move.number, now);
    refreshWaiting(access, move.number);
  });
}

/**
 * The head gained a commit that changes no code (Refs.Write.standsFor): the pull follows it at the
 * same revision, so its reviews and its decision stand. No event: the issue's own says what happened.
 */
function followHead(
  access: Repo.ContextAccess,
  number: number,
  head: Repo.Oid,
  now: number,
): void {
  PullsSql.followHead(access.context.sql, number, head);
  if (!refreshWaiting(access, number))
    ReplicationOps.recordReview(access.context, number, now);
}

/**
 * The engine's facts for a head: stored only while that's still the head. No pull event records
 * them, so when they change what the Tenant's review lists show (mergeability, the size, whose
 * move it is: a conflict waits on the author), its entry is sent here, as checksChanged sends one.
 */
function recordFacts(
  access: Repo.ContextAccess,
  number: number,
  facts: Pulls.Facts,
  now: number,
): boolean {
  const { context } = access;
  return context.storage.transactionSync(() => {
    const row = mustPullRow(access, number);
    if (row.headOid !== facts.head) return false;
    const shown =
      row.mergeable !== facts.mergeable ||
      row.commits !== facts.commits ||
      row.additions !== facts.additions ||
      row.deletions !== facts.deletions ||
      row.changedFiles !== facts.changedFiles;
    PullsSql.update(context.sql, { number, facts });
    if (!refreshWaiting(access, number) && shown)
      ReplicationOps.recordReview(context, number, now);
    return true;
  });
}

/**
 * The fork holding the head was deleted, by `by` (null: not known, as when a read finds it gone): the
 * pull stays, and its timeline's head_ref_deleted names the deleter. Its refs/pull/<n>/head is
 * advertised while its head is stored here: copied before, or kept by forks/adopt next.
 */
function markHeadGone(
  access: Repo.ContextAccess,
  number: number,
  by: Repo.Actor | null,
  now: number,
): void {
  const { context } = access;
  context.storage.transactionSync(() => {
    mustPullRow(access, number);
    PullsSql.update(context.sql, { number, headGoneAt: now });
    // The timeline's row, as GitHub's: once, since a pull already head-gone isn't marked again.
    headMoved(access, number, by, now, {
      event: "head_ref_deleted",
      type: "pulls.head_deleted",
    });
  });
}

/** The deleted fork holding the head was restored, by `by`: the pull follows it again. */
function markHeadBack(
  access: Repo.ContextAccess,
  number: number,
  by: Repo.Actor | null,
  now: number,
): void {
  const { context } = access;
  context.storage.transactionSync(() => {
    mustPullRow(access, number);
    PullsSql.update(context.sql, { number, headGoneAt: null });
    PullsSql.clearHeadKept(context.sql, number);
    headMoved(access, number, by, now, {
      event: "head_ref_restored",
      type: "pulls.head_restored",
    });
  });
}

/** The timeline's row and the event for a head deleted or restored elsewhere, in the caller's transaction. */
function headMoved(
  access: Repo.ContextAccess,
  number: number,
  by: Repo.Actor | null,
  now: number,
  what:
    | {
        readonly event: "head_ref_deleted";
        readonly type: "pulls.head_deleted";
      }
    | {
        readonly event: "head_ref_restored";
        readonly type: "pulls.head_restored";
      },
): void {
  IssuesSql.insertEvent(
    access.context.sql,
    number,
    by,
    { event: what.event },
    now,
  );
  IssuesOps.emit(
    access,
    // Someone in another repository, with no role or relation here, as a fork's pusher (forks-ops.ts).
    by === null
      ? null
      : recorded({
          actor: by,
          role: null,
          relation: "none",
          act: {
            ...Acts.nobody,
            accountId: by.accountId,
            ownerId: by.ownerId,
          },
        }),
    what.type,
    pullSubject(number),
    {},
    now,
  );
}

/**
 * The merge aspect landed the pull: record who, how and as what, and close the issue part with
 * its merge time, in the merge's transaction (the caller's).
 */
function recordMerged(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  number: number,
  merged: Pulls.Merged,
  /** What of the base's rule the merger skipped, said on the timeline's merge; null: nothing. */
  bypass: Issues.Bypass | null,
): void {
  const row = mustPullRow(access, number);
  if (row.mergedAt !== null)
    conflict("pull request " + String(number) + " is already merged");
  PullsSql.update(access.context.sql, { number, merged });
  OverlapsOps.pullMerged(access.context, number, row.baseRef, merged);
  IssuesSql.update(access.context.sql, {
    number,
    mergedAt: merged.at,
    updatedAt: merged.at,
  });
  // The timeline says merged and then closed, as GitHub's does. The feed's closing says merged and
  // names the merge's commit (GitHub's one PullRequestEvent `closed` with `merged` true, and the
  // pull_request webhook's): pulls.merged beside it says how and into what, for githost's own.
  IssuesSql.insertEvent(
    access.context.sql,
    number,
    acting.actor,
    bypass === null
      ? { event: "merged", commitOid: merged.oid }
      : { event: "merged", commitOid: merged.oid, bypass },
    merged.at,
  );
  IssuesOps.emit(
    access,
    acting,
    "pulls.merged",
    pullSubject(number),
    {
      event: "merged",
      commitOid: merged.oid,
      method: merged.method,
      baseRef: row.baseRef.startsWith("refs/")
        ? row.baseRef
        : "refs/heads/" + row.baseRef,
      ...(bypass === null ? {} : { bypass }),
    },
    merged.at,
  );
  IssuesOps.setState(
    access,
    acting,
    mustIssueRow(access, number),
    { state: "closed", stateReason: null, mergedAs: merged.oid },
    merged.at,
  );
  refreshWaiting(access, number);
}

// ---- reviewers ----

interface ReviewersChange {
  readonly number: number;
  readonly accounts: readonly Repo.AccountId[];
  readonly teams: readonly number[];
  readonly mode: "add" | "remove";
}

/** POST/DELETE /pulls/:n/requested_reviewers. The author or triage; never the author themselves. */
function requestReviewers(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  change: ReviewersChange,
  now: number,
): Pulls.Stored {
  if (change.accounts.length + change.teams.length > Pulls.MAX_REVIEWERS)
    invalid("at most " + String(Pulls.MAX_REVIEWERS) + " reviewers at once");
  const { context } = access;
  return context.storage.transactionSync(() => {
    const { sql } = context;
    const issue = mustIssueRow(access, change.number);
    if (
      acting.actor.accountId !== issue.authorId &&
      !IssuesOps.atLeast(acting, "triage")
    )
      forbidden("only the author or someone with triage access");
    if (change.mode === "add" && change.accounts.includes(issue.authorId))
      invalid("review cannot be requested from the pull request's author");
    const before = PullsSql.selectReviewers(sql, change.number);
    /** Request or unrequest one reviewer; whether anything changed. */
    const each = (kind: "account" | "team", id: number): boolean => {
      const did =
        change.mode === "add"
          ? PullsSql.insertReviewer(
              sql,
              change.number,
              kind,
              id,
              acting.act,
              now,
            )
          : PullsSql.deleteReviewer(sql, change.number, kind, id);
      if (!did) return false;
      // A person or agent asked for a review is subscribed, as on GitHub; a team's members aren't.
      if (change.mode === "add" && kind === "account")
        IssuesSql.subscribe(sql, change.number, [id], "review", now);
      happened(
        access,
        acting,
        change.number,
        {
          event:
            change.mode === "add"
              ? "review_requested"
              : "review_request_removed",
          reviewer: kind === "account" ? id : null,
          team: kind === "team" ? id : null,
        },
        change.mode === "add"
          ? "pulls.review_requested"
          : "pulls.review_request_removed",
        now,
      );
      return true;
    };
    const results = [
      ...change.accounts.map((a) => each("account", a)),
      ...change.teams.map((t) => each("team", t)),
    ];
    // Refused whole (the transaction rolls back) past the pull's cap, so its reads stay bounded.
    if (
      change.mode === "add" &&
      PullsSql.countReviewers(sql, change.number) > Pulls.MAX_REQUESTED
    )
      invalid(
        "a pull request requests at most " +
          String(Pulls.MAX_REQUESTED) +
          " reviewers and teams",
      );
    if (results.includes(true)) {
      keep(
        access,
        acting,
        "pull/" + String(change.number) + "/reviewers",
        before,
        "reviewers",
        now,
      );
      touch(access, change.number, now);
      refreshWaiting(access, change.number);
    }
    return mustPull(access, change.number);
  });
}

/**
 * A review decision changed hands (the decisions aspect, in its transaction), or a retired agent's
 * request was handed back (agent-work's handBack, which names it as `handedFrom`): the request moves
 * from `from` to `to`, each kept in the timeline as the request's removal and its new request. `to`
 * null, or `acting` null (githost itself, for one who may not be asked here): it's only taken off
 * (one can't be asked to review one's own pull request).
 */
function swapReviewer(
  access: Repo.ContextAccess,
  acting: Issues.Acting | null,
  number: number,
  from: Repo.AccountId,
  to: Repo.AccountId | null,
  now: number,
  handedFrom: Issues.HandedFrom | null = null,
): void {
  const { sql } = access.context;
  const handed = handedFrom === null ? {} : { handedFrom };
  const before = PullsSql.selectReviewers(sql, number);
  const removed = PullsSql.deleteReviewer(sql, number, "account", from);
  const added =
    to !== null &&
    acting !== null &&
    PullsSql.insertReviewer(sql, number, "account", to, acting.act, now);
  // Asked for a review, it's subscribed, as on GitHub.
  if (added) IssuesSql.subscribe(sql, number, [to], "review", now);
  if (removed)
    happened(
      access,
      acting,
      number,
      {
        event: "review_request_removed",
        reviewer: from,
        team: null,
        ...handed,
      },
      "pulls.review_request_removed",
      now,
    );
  if (added)
    happened(
      access,
      acting,
      number,
      { event: "review_requested", reviewer: to, team: null, ...handed },
      "pulls.review_requested",
      now,
    );
  if (removed || added) {
    keep(
      access,
      acting,
      "pull/" + String(number) + "/reviewers",
      before,
      "reviewers",
      now,
    );
    refreshWaiting(access, number);
  }
}

// ---- reviews ----

/** An account a required review counts as `countsAs`; null or absent, as itself. */
interface Counted {
  readonly accountId: Repo.AccountId;
  readonly countsAs?: Reach.CountsAs | null | undefined;
}

/** A pull's author, as required reviews count it. */
function authorOf(
  sql: SqlStorage,
  issue: IssuesSql.IssueRow,
  row: PullsSql.PullRow,
): Counted {
  return {
    accountId: issue.authorId,
    countsAs: ActsSql.select(sql, row.act).roleFrom,
  };
}

/**
 * The pull's author, or an agent acting for them: one the author owns, or whose chain holds the
 * author. Each may resolve the pull's threads as the author may; the gate doesn't count their
 * approvals (merge-gate.ts). An agent given a role of its own here isn't acting for the agent above
 * it: its approval of what that one wrote counts.
 */
function authorish(acting: Issues.Acting, author: Counted): boolean {
  return (
    acting.actor.accountId === author.accountId ||
    acting.actor.ownerId === author.accountId ||
    (acting.act.chain.includes(author.accountId) &&
      (!isAgentId(author.accountId) ||
        Reach.countedAs(acting.actor.accountId, acting.act.roleFrom) ===
          Reach.countedAs(author.accountId, author.countsAs)))
  );
}

const OUTSIDE_VERDICT =
  "approving or requesting changes is limited to the branches you may push to, and this pull request's base isn't one";
const OWN_VERDICT =
  "you can't approve or request changes on your own pull request";

/**
 * Whether `acting` wrote the pull: the one verdict refused, as GitHub refuses it. Anyone else's,
 * an agent acting for the author included, is recorded as theirs; the gate decides whether it
 * counts toward a required approval, and says why when it doesn't (merge-gate.ts).
 */
const isAuthor = (acting: Issues.Acting, author: Counted): boolean =>
  acting.actor.accountId === author.accountId;

function stateOfVerdict(
  v: Pulls.ReviewVerdict,
): "COMMENTED" | "APPROVED" | "CHANGES_REQUESTED" {
  return v === "APPROVE"
    ? "APPROVED"
    : v === "REQUEST_CHANGES"
      ? "CHANGES_REQUESTED"
      : "COMMENTED";
}

/** The decision at the current revision, from the standing verdicts: any change request wins. */
function decide(access: Repo.ContextAccess, number: number): void {
  const row = mustPullRow(access, number);
  const standing = PullsSql.selectStanding(
    access.context.sql,
    number,
    row.revision,
  );
  // The latest verdict per reviewer counts.
  const latest = new Map<number, string>();
  for (const r of standing) latest.set(r.authorId, r.state);
  const states = [...latest.values()];
  const decision = states.includes("CHANGES_REQUESTED")
    ? "changes_requested"
    : states.includes("APPROVED")
      ? "approved"
      : "none";
  if (decision !== row.decision)
    PullsSql.update(access.context.sql, { number, decision });
}

/**
 * Whom one review tells: each account once, at most MENTIONS_MAX across the whole review (so one
 * request's fan-out is bounded).
 */
interface ReviewTell {
  readonly seen: Set<Repo.AccountId>;
}

function reviewTell(): ReviewTell {
  return { seen: new Set() };
}

/** A text's mentions not yet told by its review, while the review has room. */
function newlyTold(
  tell: ReviewTell,
  mentions: readonly Repo.AccountId[],
): Repo.AccountId[] {
  const out: Repo.AccountId[] = [];
  for (const m of mentions) {
    if (tell.seen.size >= MENTIONS_MAX) break;
    if (tell.seen.has(m)) continue;
    tell.seen.add(m);
    out.push(m);
  }
  return out;
}

/** Write line comments for a review (submitted at once, or a pending one's), keeping given ids. */
function writeComments(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  number: number,
  /** null for a lone comment outside a review (the gateway's single comments had none either). */
  reviewId: number | null,
  commitOid: Repo.Oid,
  comments: readonly Pulls.ReviewCommentCreate[],
  ids: readonly number[],
  now: number,
  /** Whom this review tells (reviewTell): each account once. */
  tell: ReviewTell = reviewTell(),
  /** The members of the teams a lone comment mentions; a review's are its own to tell. */
  teamMentions?: Notify.TeamMentions,
): void {
  const { sql } = access.context;
  comments.forEach((c, i) => {
    let inReplyTo = c.inReplyTo ?? null;
    let at = c;
    if (inReplyTo !== null) {
      const parent = PullsSql.selectReviewCommentRow(sql, inReplyTo);
      if (
        parent === undefined ||
        parent.number !== number ||
        parent.deletedAt !== null
      )
        invalid("in_reply_to names no comment on this pull request");
      // Threads don't nest, as GitHub's don't: a reply to a reply answers the thread's first comment.
      inReplyTo = parent.inReplyTo ?? parent.commentId;
      // A reply sits where the comment it answers does, as GitHub's does: a path or line given
      // with it is ignored.
      at = {
        ...c,
        path: parent.path,
        line: parent.line ?? parent.originalLine,
        side: parent.side === "LEFT" ? "LEFT" : "RIGHT",
        startLine: parent.startLine ?? undefined,
        startSide:
          parent.startSide === null
            ? undefined
            : parent.startSide === "LEFT"
              ? "LEFT"
              : "RIGHT",
        diffHunk: parent.diffHunk,
      };
    }
    const commentId = ids[i] ?? PullsSql.nextId(sql, "review-comment");
    const mentions = newlyTold(tell, c.mentions ?? []);
    IssuesSql.insertMentions(sql, number, mentions);
    const reach = IssuesReach.judgeReach(mentions);
    PullsSql.insertReviewComment(sql, {
      commentId,
      number,
      reviewId,
      author: acting.actor,
      authorRelation: acting.relation,
      body: IssuesOps.checkBody(c.body),
      path: at.path,
      line: at.line,
      side: at.side ?? "RIGHT",
      startLine: at.startLine ?? null,
      startSide: at.startSide ?? null,
      commitOid,
      diffHunk: at.diffHunk ?? "",
      inReplyTo,
      at: now,
      reach: IssuesReach.storedReach(reach),
    });
    const told = IssuesReach.payloadReach(reach);
    IssuesOps.emit(
      access,
      acting,
      "pulls.review_comment_created",
      { kind: "review-comment", id: String(commentId) },
      {
        pull: number,
        path: at.path,
        line: at.line,
        inReplyTo,
        // How each mentioned agent hears it, for notify: {"<account id>": "now" | "send"}.
        ...(told === undefined ? {} : { reach: told }),
      },
      now,
      mentions,
      teamMentions,
    );
  });
}

/** The submitted review's bookkeeping: its row, the decision, the reviewer's request settled. */
function settleReview(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  row: PullsSql.PullRow,
  reviewId: number,
  state: "COMMENTED" | "APPROVED" | "CHANGES_REQUESTED",
  body: string,
  commitOid: Repo.Oid,
  teams: readonly number[],
  /** Whom its summary mentions, and how the agents among them hear it, as asked. */
  asked: {
    readonly mentions: readonly Repo.AccountId[];
    /**
     * The members of the teams it mentions, in its summary or its comments: told by the review, in
     * one event, since each hears of the thread once either way.
     */
    readonly teamMentions?: Notify.TeamMentions | undefined;
    /** Whom its review tells, its comments' told already (reviewTell). */
    readonly tell?: ReviewTell;
  },
  now: number,
  delegatedBy: readonly Repo.AccountId[] = [],
): void {
  const { sql } = access.context;
  const tell = asked.tell ?? reviewTell();
  const mentions = newlyTold(tell, asked.mentions);
  IssuesSql.insertMentions(sql, row.number, mentions);
  const reach = IssuesReach.judgeReach(mentions);
  PullsSql.insertReview(sql, {
    reviewId,
    number: row.number,
    author: acting.actor,
    authorRelation: acting.relation,
    state,
    body,
    // A review of an older head counts at that head's revision, so it never decides the current one
    // (0 for a head no revision recorded).
    revision: ProvenanceSql.sameCode(sql, commitOid, row.headOid)
      ? row.revision
      : (PullsSql.selectRevisionOf(sql, row.number, commitOid) ?? 0),
    commitOid,
    teams,
    act: acting.act,
    delegatedBy,
    at: now,
    reach: IssuesReach.storedReach(reach),
  });
  // Reviewing answers the request, and subscribes the reviewer to what's said next, as on GitHub.
  PullsSql.deleteReviewer(sql, row.number, "account", acting.actor.accountId);
  IssuesSql.subscribe(sql, row.number, [acting.actor.accountId], "review", now);
  decide(access, row.number);
  const told = IssuesReach.payloadReach(reach);
  // The review's place in the timeline: the page reads the review itself by this id.
  IssuesSql.insertEvent(
    sql,
    row.number,
    acting.actor,
    { event: "reviewed", reviewId, state },
    now,
  );
  IssuesOps.emit(
    access,
    acting,
    "pulls.review_submitted",
    { kind: "review", id: String(reviewId) },
    {
      pull: row.number,
      state,
      commitOid,
      ...(told === undefined ? {} : { reach: told }),
    },
    now,
    mentions,
    asked.teamMentions,
  );
  touch(access, row.number, now);
  refreshWaiting(access, row.number);
}

/**
 * POST /pulls/:n/reviews. With an event, the review is submitted with its comments; without, it
 * becomes the reviewer's pending review (one per person per pull). An author can't approve or
 * request changes on their own pull; REQUEST_CHANGES and COMMENT need a body or comments.
 */
function submitReview(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  number: number,
  create: Pulls.ReviewCreate,
  clock: number,
  /** Given through a decision: the accounts that handed it on (the decisions aspect). */
  delegatedBy: readonly Repo.AccountId[] = [],
  /** The members of the teams it mentions anywhere (NotifyTeams.expand). */
  teamMentions?: Notify.TeamMentions,
): Pulls.ReviewVal {
  const comments = create.comments ?? [];
  if (comments.length > Pulls.MAX_REVIEW_COMMENTS)
    invalid(
      "a review has at most " + String(Pulls.MAX_REVIEW_COMMENTS) + " comments",
    );
  const body = IssuesOps.checkBody(create.body ?? "");
  // Each comment's body as the review's, pending or not (main's str cap).
  for (const c of comments) IssuesOps.checkBody(c.body);
  const { context } = access;
  return context.storage.transactionSync(() => {
    const now = turnAt(access, number, clock);
    const { sql } = context;
    const row = mustPullRow(access, number);
    const issue = mustIssueRow(access, number);
    if (row.mergedAt !== null || issue.state === "closed")
      if (create.event !== undefined && create.event !== "COMMENT")
        invalid("this pull request is closed");
    if (
      create.event !== undefined &&
      create.event !== "COMMENT" &&
      !mayJudge(acting, row.baseRef)
    )
      forbidden(OUTSIDE_VERDICT);
    const commitOid = create.commitOid ?? row.headOid;
    if (
      comments.some(
        (c) =>
          c.inReplyTo === undefined &&
          c.commitOid !== undefined &&
          c.commitOid !== commitOid,
      )
    )
      invalid(
        "a review's comments are on its own commit: leave commitOid out of them, or give the review's",
      );
    if (
      PullsSql.selectPendingReview(sql, number, acting.actor.accountId) !==
      undefined
    )
      invalid(
        "you have a pending review on this pull request: submit or discard it first",
      );
    if (create.event === undefined) {
      if (
        (create.mentions ?? []).length > 0 ||
        comments.some((c) => (c.mentions ?? []).length > 0)
      )
        invalid("a pending review's mentions are given when it's submitted");
      const reviewId = PullsSql.insertPendingReview(
        sql,
        number,
        acting.actor,
        body,
        commitOid,
        now,
      );
      for (const c of comments)
        PullsSql.insertPendingComment(sql, reviewId, c, commitOid, now);
      return pendingVal(access, acting, number, reviewId);
    }
    const state = stateOfVerdict(create.event);
    if (state !== "COMMENTED" && isAuthor(acting, authorOf(sql, issue, row)))
      invalid(OWN_VERDICT);
    // The gate weighs at most MAX_VERDICTS reviewers: a new one past them comments instead, as
    // main refused it, rather than leave the pull blocked (merge-gate's verdictsCut).
    if (
      state !== "COMMENTED" &&
      PullsSql.verdictsFull(sql, number, acting.actor.accountId)
    )
      invalid(
        "at most " +
          String(PullsSql.MAX_VERDICTS) +
          " people approve or request changes on one pull request; comment instead",
      );
    if (state !== "APPROVED" && body.trim() === "" && comments.length === 0)
      invalid(
        "a review that comments or requests changes needs a body or comments",
      );
    const reviewId = PullsSql.nextId(sql, "review");
    const tell = reviewTell();
    writeComments(
      access,
      acting,
      number,
      reviewId,
      commitOid,
      comments,
      [],
      now,
      tell,
    );
    settleReview(
      access,
      acting,
      row,
      reviewId,
      state,
      body,
      commitOid,
      create.teams ?? [],
      {
        mentions: create.mentions ?? [],
        tell,
        teamMentions,
      },
      now,
      delegatedBy,
    );
    return mustReview(access, number, reviewId);
  });
}

function mustReview(
  access: Repo.ContextAccess,
  number: number,
  reviewId: number,
): Pulls.ReviewVal {
  const row =
    PullsSql.selectReviewRow(access.context.sql, number, reviewId) ??
    notFound("review " + String(reviewId) + " not found");
  return PullsSql.fromReviewRow(access.context.entity.repoId, row);
}

function pendingVal(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  number: number,
  reviewId: number,
): Pulls.ReviewVal {
  const p =
    PullsSql.selectPendingReview(
      access.context.sql,
      number,
      acting.actor.accountId,
    ) ?? notFound("review " + String(reviewId) + " not found");
  return {
    repoId: access.context.entity.repoId,
    reviewId: p.reviewId,
    pull: number,
    author: acting.actor,
    authorRelation: acting.relation,
    state: "PENDING",
    body: p.body,
    commitOid: p.commitOid,
    revision: null,
    submittedAt: null,
    delegatedBy: [],
    version: String(p.updatedAt),
  };
}

/** The caller's own pending review on a pull, with its draft comments, or undefined. */
function pendingReview(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  number: number,
): Pulls.PendingReviewVal | undefined {
  const p = PullsSql.selectPendingReview(
    access.context.sql,
    number,
    acting.actor.accountId,
  );
  return p === undefined
    ? undefined
    : {
        review: pendingVal(access, acting, number, p.reviewId),
        comments: PullsSql.selectPendingComments(
          access.context.sql,
          p.reviewId,
        ),
      };
}

/** POST /pulls/:n/reviews/:id/comments while pending: add a draft comment. Its author only. */
function addPendingComment(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  number: number,
  comment: Pulls.ReviewCommentCreate,
  now: number,
): void {
  addPendingComments(access, acting, number, [comment], undefined, now);
}

/**
 * Draft comments added to the caller's pending review together: all of them, or none. With
 * `reviewId`, only to that review: one submitted since, and another begun, is a 404.
 */
function addPendingComments(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  number: number,
  comments: readonly Pulls.ReviewCommentCreate[],
  reviewId: number | undefined,
  now: number,
): void {
  for (const comment of comments) {
    if ((comment.mentions ?? []).length > 0)
      invalid("a pending review's mentions are given when it's submitted");
    IssuesOps.checkBody(comment.body);
  }
  const { context } = access;
  context.storage.transactionSync(() => {
    const p =
      PullsSql.selectPendingReview(
        context.sql,
        number,
        acting.actor.accountId,
      ) ?? notFound("you have no pending review on this pull request");
    if (reviewId !== undefined && p.reviewId !== reviewId)
      notFound(
        "review " +
          String(reviewId) +
          " isn't your pending review on this pull request",
      );
    for (const comment of comments)
      if (
        comment.inReplyTo === undefined &&
        comment.commitOid !== undefined &&
        comment.commitOid !== p.commitOid
      )
        invalid(
          "a review's comments are on its own commit: leave commitOid out, or give the review's",
        );
    if (
      PullsSql.selectPendingCommentIds(context.sql, p.reviewId).length +
        comments.length >
      Pulls.MAX_REVIEW_COMMENTS
    )
      invalid(
        "a review has at most " +
          String(Pulls.MAX_REVIEW_COMMENTS) +
          " comments",
      );
    for (const comment of comments)
      PullsSql.insertPendingComment(
        context.sql,
        p.reviewId,
        comment,
        p.commitOid,
        now,
      );
    PullsSql.updatePendingBody(context.sql, p.reviewId, p.body, now);
  });
}

/**
 * PATCH or DELETE /pulls/:n/reviews/pending/comments/:id: change a draft comment's body, or remove
 * it (body null). The caller's own pending review only; 404 for a comment that isn't in it.
 */
function changePendingComment(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  number: number,
  commentId: number,
  text: {
    readonly body: string;
    readonly mentions: readonly Repo.AccountId[];
  } | null,
  now: number,
): void {
  // As adding a draft: whom the review tells is asked once, when it's submitted.
  if (text !== null && text.mentions.length > 0)
    invalid(
      "a pending review's mentions and reach are given when it's submitted",
    );
  const body = text === null ? null : IssuesOps.checkBody(text.body);
  const { context } = access;
  context.storage.transactionSync(() => {
    const p =
      PullsSql.selectPendingReview(
        context.sql,
        number,
        acting.actor.accountId,
      ) ?? notFound("you have no pending review on this pull request");
    const found =
      body === null
        ? PullsSql.deletePendingComment(context.sql, p.reviewId, commentId)
        : PullsSql.updatePendingComment(
            context.sql,
            p.reviewId,
            commentId,
            body,
            now,
          );
    if (!found)
      notFound("no comment " + String(commentId) + " in your pending review");
    PullsSql.updatePendingBody(context.sql, p.reviewId, p.body, now);
  });
}

/** POST /pulls/:n/reviews/:id/events: submit the caller's pending review; ids are kept. */
function submitPending(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  number: number,
  event: Pulls.ReviewVerdict,
  body: string | undefined,
  clock: number,
  /** Whom the review mentions: told at submit, for the whole review. */
  asked: {
    readonly mentions: readonly Repo.AccountId[];
    readonly teamMentions?: Notify.TeamMentions | undefined;
  } = { mentions: [] },
  /** The reviewer's teams, which an approval keeps (code owners). */
  teams: readonly number[] = [],
): Pulls.ReviewVal {
  const { context } = access;
  return context.storage.transactionSync(() => {
    const now = turnAt(access, number, clock);
    const { sql } = context;
    const p =
      PullsSql.selectPendingReview(sql, number, acting.actor.accountId) ??
      notFound("you have no pending review on this pull request");
    const row = mustPullRow(access, number);
    const issue = mustIssueRow(access, number);
    const state = stateOfVerdict(event);
    const text = IssuesOps.checkBody(body ?? p.body);
    const comments = PullsSql.selectPendingComments(sql, p.reviewId);
    if (state !== "COMMENTED" && !mayJudge(acting, row.baseRef))
      forbidden(OUTSIDE_VERDICT);
    if (state !== "COMMENTED" && isAuthor(acting, authorOf(sql, issue, row)))
      invalid(OWN_VERDICT);
    // The gate weighs at most MAX_VERDICTS reviewers: a new one past them comments instead, as
    // main refused it, rather than leave the pull blocked (merge-gate's verdictsCut).
    if (
      state !== "COMMENTED" &&
      PullsSql.verdictsFull(sql, number, acting.actor.accountId)
    )
      invalid(
        "at most " +
          String(PullsSql.MAX_VERDICTS) +
          " people approve or request changes on one pull request; comment instead",
      );
    if (state !== "APPROVED" && text.trim() === "" && comments.length === 0)
      invalid(
        "a review that comments or requests changes needs a body or comments",
      );
    const ids = PullsSql.selectPendingCommentIds(sql, p.reviewId);
    PullsSql.deletePendingReview(sql, p.reviewId);
    writeComments(
      access,
      acting,
      number,
      p.reviewId,
      p.commitOid,
      comments,
      ids,
      now,
    );
    settleReview(
      access,
      acting,
      row,
      p.reviewId,
      state,
      text,
      p.commitOid,
      teams,
      asked,
      now,
    );
    return mustReview(access, number, p.reviewId);
  });
}

/** DELETE /pulls/:n/reviews/:id while pending: discard it, kept as a version its author can restore. */
function discardPending(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  number: number,
  now: number,
): void {
  const { context } = access;
  context.storage.transactionSync(() => {
    const p =
      PullsSql.selectPendingReview(
        context.sql,
        number,
        acting.actor.accountId,
      ) ?? notFound("you have no pending review on this pull request");
    keep(
      access,
      acting,
      "pending/" + String(p.reviewId),
      {
        number,
        body: p.body,
        commitOid: p.commitOid,
        comments: PullsSql.selectPendingComments(context.sql, p.reviewId),
      },
      "discard",
      now,
    );
    PullsSql.deletePendingReview(context.sql, p.reviewId);
  });
}

/** PUT /pulls/:n/reviews/:id: the review's author edits its body; the prior one is kept. */
function editReview(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  number: number,
  reviewId: number,
  body: string,
  now: number,
  /** The text the edit began from (IssuesOps.mustBeAsRead). */
  bodyWas?: string,
): Pulls.ReviewVal {
  const text = IssuesOps.checkBody(body);
  const { context } = access;
  return context.storage.transactionSync(() => {
    // The caller's own pending one: a draft, so nothing is kept or told.
    const pending = PullsSql.selectPendingReview(
      context.sql,
      number,
      acting.actor.accountId,
    );
    if (pending?.reviewId === reviewId) {
      IssuesOps.mustBeAsRead("review", pending.body, bodyWas, text);
      PullsSql.updatePendingBody(context.sql, reviewId, text, now);
      return pendingVal(access, acting, number, reviewId);
    }
    const r =
      PullsSql.selectReviewRow(context.sql, number, reviewId) ??
      notFound("review " + String(reviewId) + " not found");
    if (r.authorId !== acting.actor.accountId)
      forbidden("only the review's author can edit it");
    IssuesOps.mustBeAsRead("review", r.body, bodyWas, text);
    if (r.body !== text) {
      const version = keep(
        access,
        acting,
        "review/" + String(reviewId),
        { state: r.state, body: r.body },
        "edit",
        now,
      );
      PullsSql.updateReview(context.sql, reviewId, r.state, text, now);
      DecisionsSql.renote(context.sql, number, r, text);
      IssuesOps.emit(
        access,
        acting,
        "pulls.review_edited",
        { kind: "review", id: String(reviewId) },
        { pull: number, changes: { body: { version } } },
        now,
      );
    }
    return mustReview(access, number, reviewId);
  });
}

/**
 * PUT /pulls/:n/reviews/:id/dismissals: write access. An approval or change request stops
 * counting; the decision is recomputed. The prior state is kept, so a person can undo it.
 */
function dismissReview(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  number: number,
  reviewId: number,
  message: string,
  now: number,
): Pulls.ReviewVal {
  if (!IssuesOps.atLeast(acting, "write"))
    forbidden("dismissing a review needs write access");
  const { context } = access;
  return context.storage.transactionSync(() => {
    const r =
      PullsSql.selectReviewRow(context.sql, number, reviewId) ??
      notFound("review " + String(reviewId) + " not found");
    if (r.state !== "APPROVED" && r.state !== "CHANGES_REQUESTED")
      invalid("only approvals and change requests can be dismissed");
    keep(
      access,
      acting,
      "review/" + String(reviewId),
      { state: r.state, body: r.body },
      "dismiss",
      now,
    );
    PullsSql.updateReview(context.sql, reviewId, "DISMISSED", r.body, now);
    decide(access, number);
    happened(
      access,
      acting,
      number,
      { event: "review_dismissed", reviewId, message },
      "pulls.review_dismissed",
      now,
    );
    touch(access, number, now);
    refreshWaiting(access, number);
    return mustReview(access, number, reviewId);
  });
}

// ---- review comments and threads ----

/** POST /pulls/:n/comments: a single line comment, or a reply in a thread, outside a review. */
function commentOnLine(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  number: number,
  comment: Pulls.ReviewCommentCreate,
  clock: number,
  /** The members of the teams it mentions (NotifyTeams.expand). */
  teamMentions?: Notify.TeamMentions,
): Pulls.ReviewCommentVal {
  const { context } = access;
  return context.storage.transactionSync(() => {
    const now = turnAt(access, number, clock);
    const row = mustPullRow(access, number);
    const issue = mustIssueRow(access, number);
    if (issue.locked !== 0 && !IssuesOps.atLeast(acting, "write"))
      forbidden("this conversation is locked");
    if (
      comment.inReplyTo === undefined &&
      comment.commitOid !== undefined &&
      !ProvenanceSql.sameCode(context.sql, comment.commitOid, row.headOid)
    )
      conflict(
        "the head has moved since this diff was read: reload it and comment on the new head",
      );
    const commentId = PullsSql.nextId(context.sql, "review-comment");
    writeComments(
      access,
      acting,
      number,
      null,
      row.headOid,
      [comment],
      [commentId],
      now,
      undefined,
      teamMentions,
    );
    touch(access, number, now);
    refreshWaiting(access, number);
    return (
      PullsSql.selectReviewComment(
        context.sql,
        context.entity.repoId,
        commentId,
      ) ?? notFound("comment " + String(commentId) + " not found")
    );
  });
}

function mustReviewComment(
  access: Repo.ContextAccess,
  commentId: number,
): PullsSql.ReviewCommentRow {
  const row = PullsSql.selectReviewCommentRow(access.context.sql, commentId);
  if (row === undefined || row.deletedAt !== null)
    notFound("comment " + String(commentId) + " not found");
  return row;
}

/**
 * POST /pulls/comments/:id/reactions: the comment must be live, and a locked conversation takes
 * reactions from write up. The reaction itself is the issues aspect's (it owns reactions). No await
 * separates the check from the write, so nothing interleaves.
 */
function reactOnLine(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  commentId: number,
  content: Issues.Reaction,
  now: number,
): boolean {
  const comment = mustReviewComment(access, commentId);
  const issue = mustIssueRow(access, comment.number);
  if (issue.locked !== 0 && !IssuesOps.atLeast(acting, "write"))
    forbidden("this conversation is locked");
  return IssuesOps.react(
    access,
    acting,
    { subject: "review-comment", subjectId: commentId, content },
    now,
  );
}

/** DELETE /pulls/comments/:id/reactions/:content: the caller's own. */
function unreactOnLine(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  commentId: number,
  content: Issues.Reaction,
  now: number,
): void {
  mustReviewComment(access, commentId);
  IssuesOps.unreact(
    access,
    acting,
    { subject: "review-comment", subjectId: commentId, content },
    now,
  );
}

/** The caller's own draft comment with this id, or undefined: a pending review is its author's. */
function draft(
  access: Repo.ContextAccess,
  acting: Issues.Acting | null,
  commentId: number,
): Pulls.ReviewCommentVal | undefined {
  const { context } = access;
  return acting === null
    ? undefined
    : PullsSql.selectDrafts(context.sql, context.entity.repoId, acting, {
        commentId,
      })[0];
}

/**
 * The line comments of the caller's own pending review with this id, or undefined when it isn't
 * one: GET /pulls/:n/reviews/:id/comments reads a submitted review's otherwise.
 */
function draftsOf(
  access: Repo.ContextAccess,
  acting: Issues.Acting | null,
  number: number,
  reviewId: number,
): readonly Pulls.ReviewCommentVal[] | undefined {
  const { context } = access;
  if (
    acting === null ||
    PullsSql.selectPendingReview(context.sql, number, acting.actor.accountId)
      ?.reviewId !== reviewId
  )
    return undefined;
  return PullsSql.selectDrafts(context.sql, context.entity.repoId, acting, {
    reviewId,
  });
}

/**
 * PATCH /pulls/comments/:id: the author or triage; the prior body is kept. The caller's own draft
 * takes its new body as changePendingComment writes it.
 */
function editLineComment(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  commentId: number,
  body: string,
  now: number,
  /** The text the edit began from (IssuesOps.mustBeAsRead). */
  bodyWas?: string,
): Pulls.ReviewCommentVal {
  const text = IssuesOps.checkBody(body);
  if (text.trim() === "") invalid("body cannot be blank");
  const { context } = access;
  return context.storage.transactionSync(() => {
    const mine = draft(access, acting, commentId);
    if (mine !== undefined) {
      IssuesOps.mustBeAsRead("comment", mine.body, bodyWas, text);
      changePendingComment(
        access,
        acting,
        mine.pull,
        commentId,
        { body: text, mentions: [] },
        now,
      );
      return draft(access, acting, commentId) ?? mine;
    }
    const row = mustReviewComment(access, commentId);
    if (
      row.authorId !== acting.actor.accountId &&
      !IssuesOps.atLeast(acting, "triage")
    )
      forbidden("only the comment's author or someone with triage access");
    IssuesOps.mustBeAsRead("comment", row.body, bodyWas, text);
    if (row.body !== text) {
      const version = keep(
        access,
        acting,
        "review-comment/" + String(commentId),
        row.body,
        "edit",
        now,
      );
      // A line comment stamped ahead of the clock (turnAt) still reads as edited after it.
      PullsSql.updateReviewCommentBody(
        context.sql,
        commentId,
        text,
        Math.max(now, row.createdAt + 1),
      );
      IssuesOps.emit(
        access,
        acting,
        "pulls.review_comment_edited",
        { kind: "review-comment", id: String(commentId) },
        { pull: row.number, changes: { body: { version } } },
        now,
      );
      touch(access, row.number, now);
    }
    return (
      PullsSql.selectReviewComment(
        context.sql,
        context.entity.repoId,
        commentId,
      ) ?? notFound("comment " + String(commentId) + " not found")
    );
  });
}

/**
 * DELETE /pulls/comments/:id: the author or triage. A tombstone, restorable for the window; the
 * caller's own draft is removed.
 */
function deleteLineComment(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  commentId: number,
  now: number,
): void {
  const { context } = access;
  context.storage.transactionSync(() => {
    const mine = draft(access, acting, commentId);
    if (mine !== undefined) {
      changePendingComment(access, acting, mine.pull, commentId, null, now);
      return;
    }
    const row = mustReviewComment(access, commentId);
    if (
      row.authorId !== acting.actor.accountId &&
      !IssuesOps.atLeast(acting, "triage")
    )
      forbidden("only the comment's author or someone with triage access");
    keep(
      access,
      acting,
      "review-comment/" + String(commentId),
      row.body,
      "delete",
      now,
    );
    PullsSql.markReviewCommentDeleted(
      context.sql,
      commentId,
      now,
      acting.actor.accountId,
    );
    IssuesOps.emit(
      access,
      acting,
      "pulls.review_comment_deleted",
      { kind: "review-comment", id: String(commentId) },
      { pull: row.number },
      now,
    );
    touch(access, row.number, now);
  });
}

/** Resolve or unresolve the thread a comment is in: the pull's author or write access. */
function resolveThread(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  commentId: number,
  resolved: boolean,
  now: number,
): void {
  const { context } = access;
  context.storage.transactionSync(() => {
    const rootId =
      PullsSql.selectThreadRoot(context.sql, commentId) ??
      notFound("thread not found");
    const thread =
      PullsSql.selectThreadRow(context.sql, rootId) ??
      notFound("thread not found");
    const issue = mustIssueRow(access, thread.number);
    if (
      issue.authorId !== acting.actor.accountId &&
      !IssuesOps.atLeast(acting, "write")
    )
      forbidden("only the pull request's author or someone with write access");
    // A locked conversation is settled by those who write here, its author no more (main: triage).
    if (issue.locked !== 0 && !IssuesOps.atLeast(acting, "write"))
      forbidden("this conversation is locked");
    if ((thread.resolvedAt !== null) === resolved) return;
    keep(
      access,
      acting,
      "thread/" + String(rootId),
      {
        resolvedAt: thread.resolvedAt,
        resolvedById: thread.resolvedById,
        resolvedByOwnerId: thread.resolvedByOwnerId,
      },
      resolved ? "resolve" : "unresolve",
      now,
    );
    PullsSql.updateThread(
      context.sql,
      rootId,
      resolved ? { at: now, by: acting.actor } : null,
    );
    // The pull's timeline says it too, as the repository's stream does (githost#18).
    IssuesSql.insertEvent(
      context.sql,
      thread.number,
      acting.actor,
      {
        event: resolved ? "review_thread_resolved" : "review_thread_unresolved",
        threadId: rootId,
      },
      now,
    );
    IssuesOps.emit(
      access,
      acting,
      resolved ? "pulls.thread_resolved" : "pulls.thread_unresolved",
      { kind: "review-comment", id: String(rootId) },
      { pull: thread.number },
      now,
    );
    touch(access, thread.number, now);
  });
}

/** GET /pulls/:n/threads: a page of threads, each with its live comments. */
function threads(
  access: Repo.ContextAccess,
  number: number,
  after: number,
  limit: number,
  order: Pulls.PageOrder = "asc",
): Repo.Page<Pulls.ReviewThreadVal> {
  mustPullRow(access, number);
  return PullsSql.selectThreads(
    access.context.sql,
    access.context.entity.repoId,
    number,
    after,
    limit,
    THREAD_COMMENTS,
    Pulls.MAX_THREAD_BYTES,
    order,
  );
}

/** GET /pulls/:n/threads/:id: one thread with its live comments (at most 100), or undefined. */
function thread(
  access: Repo.ContextAccess,
  number: number,
  threadId: number,
): Pulls.ReviewThreadVal | undefined {
  mustPullRow(access, number);
  // The page from just before it: the thread itself when it's this pull's and has live comments.
  const [t] = PullsSql.selectThreads(
    access.context.sql,
    access.context.entity.repoId,
    number,
    threadId - 1,
    1,
    THREAD_COMMENTS,
    Pulls.MAX_THREAD_BYTES,
  ).items;
  return t?.threadId === threadId ? t : undefined;
}

/**
 * GET /pulls/:n/reviews/:id: a submitted review, or the caller's own pending one with that id
 * (`acting` null for one signed out); undefined for any other.
 */
function review(
  access: Repo.ContextAccess,
  acting: Issues.Acting | null,
  number: number,
  reviewId: number,
): Pulls.ReviewVal | undefined {
  mustPullRow(access, number);
  const submitted = PullsSql.selectReview(
    access.context.sql,
    access.context.entity.repoId,
    number,
    reviewId,
  );
  if (submitted !== undefined || acting === null) return submitted;
  const mine = pendingReview(access, acting, number)?.review;
  return mine?.reviewId === reviewId ? mine : undefined;
}

// ---- undo ----

function fieldOf(v: unknown, name: string): unknown {
  if (typeof v !== "object" || v === null || !Object.hasOwn(v, name))
    return undefined;
  const f: unknown = Reflect.get(v, name);
  return f;
}

/**
 * Whether `acting` may read `thingId`'s history: who may make the change (restoreVersion's rules),
 * as IssuesOps.mayReadHistory says why. A pending review's versions are filtered to its author's
 * own by the route.
 */
function mayReadHistory(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  thingId: string,
): boolean {
  const { sql } = access.context;
  const [kind, idText] = thingId.split("/");
  const id = Number(idText);
  if (!Number.isSafeInteger(id) || id < 1) return false;
  const own = (authorId: number): boolean =>
    authorId === acting.actor.accountId;
  if (kind === "review") {
    const r = sql
      .exec<{ authorId: number }>(
        "SELECT author_id AS authorId FROM reviews WHERE review_id = ?",
        id,
      )
      .toArray()[0];
    return (
      r !== undefined && (own(r.authorId) || IssuesOps.atLeast(acting, "write"))
    );
  }
  if (kind === "review-comment") {
    const row = PullsSql.selectReviewCommentRow(sql, id);
    return (
      row !== undefined &&
      (own(row.authorId) || IssuesOps.atLeast(acting, "triage"))
    );
  }
  if (kind === "thread") {
    const thread = PullsSql.selectThreadRow(sql, id);
    const issue =
      thread === undefined
        ? undefined
        : IssuesSql.selectRow(sql, thread.number);
    return (
      issue !== undefined &&
      (own(issue.authorId) || IssuesOps.atLeast(acting, "write"))
    );
  }
  if (kind === "pending") return true;
  if (kind === "pull") {
    const issue = IssuesSql.selectRow(sql, id);
    return (
      issue !== undefined &&
      (own(issue.authorId) || IssuesOps.atLeast(acting, "triage"))
    );
  }
  return false;
}

/**
 * POST …/versions/:v/restore for the pulls aspect's things, through the same rules as the change it
 * undoes. A restore is a new version itself; history is never rewritten.
 */
function restoreVersion(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  restore: Issues.Restore,
  now: number,
): void {
  const { context } = access;
  const [kind, idText, part] = restore.thingId.split("/");
  const id = Number(idText);
  if (!Number.isSafeInteger(id) || id < 1)
    notFound("no such thing " + restore.thingId);
  const reason = "restore v" + String(restore.version);
  context.storage.transactionSync(() => {
    const { sql } = context;
    const version = readVersion(
      sql,
      PullsSql.VERSIONS_TABLE,
      restore.thingId,
      restore.version,
    );
    if (version === undefined)
      notFound(restore.thingId + " has no version " + String(restore.version));
    const prior: unknown = JSON.parse(version.prior);
    if (kind === "review") {
      const number =
        sql
          .exec<{ number: number }>(
            "SELECT number FROM reviews WHERE review_id = ?",
            id,
          )
          .toArray()[0]?.number ??
        notFound("review " + String(id) + " not found");
      const r =
        PullsSql.selectReviewRow(sql, number, id) ??
        notFound("review " + String(id) + " not found");
      const state = fieldOf(prior, "state");
      const body = fieldOf(prior, "body");
      const restoresVerdict = state !== r.state;
      if (restoresVerdict && !IssuesOps.atLeast(acting, "write"))
        forbidden("this needs write access");
      // Only a person's dismissal is undone: an approval a push or a new base ended was of another
      // change, and one given before the base changed was never weighed against this one.
      if (
        restoresVerdict &&
        state === "APPROVED" &&
        (PullsSql.wasDismissedByGithost(sql, id) ||
          PullsSql.baseChangedSince(sql, number, version.at))
      )
        invalid(
          "the pull request changed since this approval: ask for a new review",
        );
      if (!restoresVerdict && r.authorId !== acting.actor.accountId)
        forbidden("only the review's author can edit it");
      keep(
        access,
        acting,
        restore.thingId,
        { state: r.state, body: r.body },
        reason,
        now,
      );
      PullsSql.updateReview(
        sql,
        id,
        typeof state === "string" ? state : r.state,
        typeof body === "string" ? body : r.body,
        now,
      );
      if (typeof body === "string") DecisionsSql.renote(sql, number, r, body);
      decide(access, number);
      IssuesOps.emit(
        access,
        acting,
        "pulls.review_restored",
        { kind: "review", id: String(id) },
        { pull: number, version: restore.version },
        now,
      );
      touch(access, number, now);
      refreshWaiting(access, number);
      return;
    }
    if (kind === "review-comment") {
      const row =
        PullsSql.selectReviewCommentRow(sql, id) ??
        notFound("comment " + String(id) + " not found");
      if (
        row.authorId !== acting.actor.accountId &&
        !IssuesOps.atLeast(acting, "triage")
      )
        forbidden("only the comment's author or someone with triage access");
      keep(access, acting, restore.thingId, row.body, reason, now);
      if (row.deletedAt !== null)
        PullsSql.markReviewCommentDeleted(sql, id, null, null);
      if (typeof prior === "string")
        PullsSql.updateReviewCommentBody(sql, id, prior, now);
      IssuesOps.emit(
        access,
        acting,
        "pulls.review_comment_restored",
        { kind: "review-comment", id: String(id) },
        { pull: row.number, version: restore.version },
        now,
      );
      touch(access, row.number, now);
      return;
    }
    if (kind === "thread") {
      const thread =
        PullsSql.selectThreadRow(sql, id) ?? notFound("thread not found");
      const issue = mustIssueRow(access, thread.number);
      if (
        issue.authorId !== acting.actor.accountId &&
        !IssuesOps.atLeast(acting, "write")
      )
        forbidden(
          "only the pull request's author or someone with write access",
        );
      keep(
        access,
        acting,
        restore.thingId,
        {
          resolvedAt: thread.resolvedAt,
          resolvedById: thread.resolvedById,
          resolvedByOwnerId: thread.resolvedByOwnerId,
        },
        reason,
        now,
      );
      const at = fieldOf(prior, "resolvedAt");
      const by = fieldOf(prior, "resolvedById");
      const owner = fieldOf(prior, "resolvedByOwnerId");
      PullsSql.updateThread(
        sql,
        id,
        typeof at === "number" && typeof by === "number"
          ? {
              at,
              by: {
                accountId: by,
                ownerId: typeof owner === "number" ? owner : null,
              },
            }
          : null,
      );
      touch(access, thread.number, now);
      return;
    }
    if (kind === "pending") {
      const number = fieldOf(prior, "number");
      const commitOid = fieldOf(prior, "commitOid");
      const body = fieldOf(prior, "body");
      const comments = fieldOf(prior, "comments");
      if (typeof number !== "number" || typeof commitOid !== "string")
        invalid("version holds no pending review");
      if (version.actor !== acting.actor.accountId)
        forbidden("only its author can restore a pending review");
      if (
        PullsSql.selectPendingReview(sql, number, acting.actor.accountId) !==
        undefined
      )
        invalid(
          "you have a pending review on this pull request: submit or discard it first",
        );
      const reviewId = PullsSql.insertPendingReview(
        sql,
        number,
        acting.actor,
        typeof body === "string" ? body : "",
        commitOid,
        now,
      );
      for (const c of Array.isArray(comments) ? comments : []) {
        const path = fieldOf(c, "path");
        const text = fieldOf(c, "body");
        const line = fieldOf(c, "line");
        if (
          typeof path !== "string" ||
          typeof text !== "string" ||
          typeof line !== "number"
        )
          continue;
        const sideValue = fieldOf(c, "side");
        const startLine = fieldOf(c, "startLine");
        const startSide = fieldOf(c, "startSide");
        const diffHunk = fieldOf(c, "diffHunk");
        const inReplyTo = fieldOf(c, "inReplyTo");
        PullsSql.insertPendingComment(
          sql,
          reviewId,
          {
            path,
            body: text,
            line,
            side: sideValue === "LEFT" ? "LEFT" : "RIGHT",
            startLine: typeof startLine === "number" ? startLine : undefined,
            startSide:
              startSide === "LEFT"
                ? "LEFT"
                : startSide === "RIGHT"
                  ? "RIGHT"
                  : undefined,
            diffHunk: typeof diffHunk === "string" ? diffHunk : undefined,
            inReplyTo: typeof inReplyTo === "number" ? inReplyTo : undefined,
          },
          commitOid,
          now,
        );
      }
      return;
    }
    if (kind === "pull") {
      const row = mustPullRow(access, id);
      const issue = mustIssueRow(access, id);
      const own = issue.authorId === acting.actor.accountId;
      if (part === "reviewers") {
        if (!own && !IssuesOps.atLeast(acting, "triage"))
          forbidden("only the author or someone with triage access");
        const before = PullsSql.selectReviewers(sql, id);
        keep(access, acting, restore.thingId, before, reason, now);
        const want = (key: string): number[] => {
          const v = fieldOf(prior, key);
          return Array.isArray(v)
            ? v
                .filter((x): x is number => typeof x === "number")
                .slice(0, Pulls.MAX_REQUESTED)
            : [];
        };
        for (const a of before.accounts)
          PullsSql.deleteReviewer(sql, id, "account", a);
        for (const t of before.teams)
          PullsSql.deleteReviewer(sql, id, "team", t);
        for (const a of want("accounts"))
          PullsSql.insertReviewer(sql, id, "account", a, acting.act, now);
        for (const t of want("teams"))
          PullsSql.insertReviewer(sql, id, "team", t, acting.act, now);
      } else if (part === "base")
        // Not a plain undo: approvals, auto-merge and the queue follow a base (editPull's callers).
        invalid("change the pull request's base instead of restoring it");
      else if (part === "draft") {
        if (!own && !IssuesOps.atLeast(acting, "write"))
          forbidden(
            "only the author or someone with write access can change this",
          );
        keep(access, acting, restore.thingId, row.draft !== 0, reason, now);
        PullsSql.update(sql, { number: id, draft: prior === true });
      } else notFound("no such thing " + restore.thingId);
      IssuesSql.insertEvent(
        sql,
        id,
        acting.actor,
        { event: "restored", thing: restore.thingId, version: restore.version },
        now,
      );
      IssuesOps.emit(
        access,
        acting,
        "pulls.restored",
        pullSubject(id),
        { thing: restore.thingId, version: restore.version },
        now,
      );
      touch(access, id, now);
      refreshWaiting(access, id);
      return;
    }
    notFound("no such thing " + restore.thingId);
  });
}

/** What one sweep step did: the bytes it freed (off the payer's usage), and when it runs next. */
interface SweepStep {
  readonly bytes: number;
  readonly next: number | null;
}

/**
 * pulls/sweep's work: one bounded step of retention, in one transaction. It purges a page of the
 * tombstones and a page of the versions past the restore window, then sets the sweep's mark to when
 * it's next due (now, if a page was full) and enqueues itself for then, or clears the mark.
 */
function sweep(access: Repo.ContextAccess, now: number): SweepStep {
  const { context } = access;
  const before = now - RESTORE_WINDOW_MS;
  return context.storage.transactionSync(() => {
    const tombstones = PullsSql.purgeReviewComments(
      context.sql,
      before,
      SWEEP_PAGE,
    );
    const swept = sweepVersions(context.sql, PullsSql.VERSIONS_TABLE, now, {
      page: SWEEP_PAGE,
    });
    const next =
      tombstones || swept.more ? now : PullsSql.selectNextSweepDue(context.sql);
    PullsSql.setSweepDue(context.sql, next);
    if (next !== null)
      QueueSql.enqueue(
        context.sql,
        { type: "pulls/sweep" },
        { priority: Queue.PRIORITY_BACKGROUND, scheduled: next },
      );
    StoredSql.addStoredBytes(context.sql, -swept.bytes);
    return { bytes: swept.bytes, next };
  });
}

// ---- the page read ----

const ALLOWED: Issues.Allowance = { allowed: true, reason: null, hint: null };

function refused(reason: string, hint: string | null): Issues.Allowance {
  return { allowed: false, reason, hint };
}

/** The review controls' allowances: the same rules submitReview, dismissReview and resolveThread keep. */
function pullAllowances(
  sql: SqlStorage,
  acting: Issues.Acting | null,
  issue: IssuesSql.IssueRow,
  row: PullsSql.PullRow,
  base: Issues.Viewer,
): Readonly<Record<Pulls.ViewerAction, Issues.Allowance>> {
  if (acting === null) {
    const signIn = refused("You're not signed in.", "Sign in to review.");
    return {
      review: signIn,
      approve: signIn,
      dismiss: signIn,
      resolve: signIn,
    };
  }
  const review =
    issue.state !== "open"
      ? refused("This pull request is closed.", null)
      : base.can.comment;
  const author = authorOf(sql, issue, row);
  const own = authorish(acting, author);
  const write = IssuesOps.atLeast(acting, "write");
  return {
    review,
    // A verdict (approve or request changes) is pulls:review's, which asks write (actions.ts).
    approve: !review.allowed
      ? review
      : isAuthor(acting, author)
        ? refused("You can't approve your own pull request.", null)
        : !write
          ? refused(
              "Only people with write access to the base branch can approve or request changes.",
              null,
            )
          : ALLOWED,
    dismiss: write
      ? ALLOWED
      : refused("Dismissing a review needs write access.", null),
    resolve:
      own || write
        ? ALLOWED
        : refused(
            "Only the pull request's author or someone with write access can resolve a thread.",
            null,
          ),
  };
}

/** A timeline item with its same-repository pull source's draft filled (the issues aspect can't). */
function withDraft(
  access: Repo.ContextAccess,
  item: Issues.TimelineItem,
): Issues.TimelineItem {
  if (item.kind !== "event") return item;
  const source = item.event.source;
  if (source?.isPull !== true) return item;
  const draft = PullsSql.selectDraft(access.context.sql, source.number) ?? null;
  return {
    kind: "event",
    event: { ...item.event, source: { ...source, draft } },
  };
}

function withDrafts(
  access: Repo.ContextAccess,
  timeline: Issues.TimelineWindow,
): Issues.TimelineWindow {
  const fill = (items: readonly Issues.TimelineItem[]): Issues.TimelineItem[] =>
    items.map((item) => withDraft(access, item));
  return {
    ...timeline,
    head: fill(timeline.head),
    middle:
      timeline.middle === null
        ? null
        : { ...timeline.middle, items: fill(timeline.middle.items) },
    tail: fill(timeline.tail),
  };
}

/**
 * GET /issues/:n/page: the issues aspect's read, with the drafts of linked pull requests filled
 * (the "Linked pull request" band). The route calls this, not IssuesOps' own.
 */
function readIssuePage(
  access: Repo.ContextAccess,
  acting: Issues.Acting | null,
  number: number,
  params: Issues.PageParams,
): Issues.PageRead {
  const page = IssuesOps.readIssuePage(access, acting, number, params);
  return { ...page, timeline: withDrafts(access, page.timeline) };
}

/** The reviews a timeline window's `reviewed` events name, in the window's order. */
function windowReviews(
  access: Repo.ContextAccess,
  number: number,
  timeline: Issues.TimelineWindow,
): Pulls.ReviewVal[] {
  const items = [
    ...timeline.head,
    ...(timeline.middle?.items ?? []),
    ...timeline.tail,
  ];
  return items.flatMap((item) => {
    if (item.kind !== "event" || item.event.data.event !== "reviewed")
      return [];
    const review = PullsSql.selectReview(
      access.context.sql,
      access.context.entity.repoId,
      number,
      item.event.data.reviewId,
    );
    return review === undefined ? [] : [review];
  });
}

/** The pull page's threads: the newest, in the order they began; `next` when older ones are left out. */
function newestThreads(
  access: Repo.ContextAccess,
  number: number,
): Repo.Page<Pulls.ReviewThreadVal> {
  const page = PullsSql.selectThreads(
    access.context.sql,
    access.context.entity.repoId,
    number,
    0,
    Pulls.PAGE_THREADS,
    Pulls.PAGE_THREAD_COMMENTS,
    Pulls.MAX_THREAD_BYTES,
    "desc",
  );
  return { items: page.items.toReversed(), next: page.next };
}

/**
 * GET /pulls/:n/page: the pull, what the caller may do, the issue part's timeline window with the
 * reviews it names, the first threads, and the caller's own pending review.
 */
function readPullPage(
  access: Repo.ContextAccess,
  acting: Issues.Acting | null,
  number: number,
  params: Issues.PageParams,
): Pulls.PageRead {
  const pull = mustPull(access, number);
  const issueRow = mustIssueRow(access, number);
  const page = readIssuePage(access, acting, number, params);
  const own =
    acting === null ? undefined : pendingReview(access, acting, number);
  const threads = newestThreads(access, number);
  return {
    pull,
    viewer: {
      ...page.viewer,
      reacted: [
        ...(page.viewer.reacted ?? []),
        ...(acting === null
          ? []
          : IssuesSql.selectReacted(
              access.context.sql,
              "review-comment",
              threads.items.flatMap((t) => t.comments.map((c) => c.commentId)),
              acting.actor.accountId,
            )),
      ],
      pull: pullAllowances(
        access.context.sql,
        acting,
        issueRow,
        mustPullRow(access, number),
        page.viewer,
      ),
    },
    timeline: page.timeline,
    reviews: windowReviews(access, number, page.timeline),
    verdicts: PullsSql.selectReviewerVerdicts(
      access.context.sql,
      access.context.entity.repoId,
      number,
      Pulls.PAGE_VERDICTS,
    ),
    threads,
    unresolved: PullsSql.countUnresolvedThreads(access.context.sql, number),
    pending: own ?? null,
    labels: page.labels,
    milestones: page.milestones,
  };
}

export type {
  SweepStep,
  PullOpen as Open,
  PullEdit as Edit,
  HeadMove,
  ReviewersChange,
  WaitingFacts,
};
export {
  draft,
  draftsOf,
  readPullPage,
  readIssuePage,
  mayReadHistory,
  reactOnLine,
  unreactOnLine,
  mustPull,
  mustReviewComment,
  waitingOn,
  refreshWaiting,
  checksChanged,
  openPull,
  openProposal,
  editPull,
  mayJudge,
  moveHead,
  followHead,
  recordFacts,
  turnAt,
  markHeadGone,
  markHeadBack,
  recordMerged,
  requestReviewers,
  swapReviewer,
  submitReview,
  pendingReview,
  addPendingComment,
  addPendingComments,
  changePendingComment,
  submitPending,
  discardPending,
  editReview,
  dismissReview,
  commentOnLine,
  editLineComment,
  deleteLineComment,
  resolveThread,
  threads,
  thread,
  review,
  restoreVersion,
  sweep,
};

/** Kept here for the aspects that read it from pulls-ops; it lives in pulls.ts. */
export { MAX_TRACKING } from "./pulls.ts";
