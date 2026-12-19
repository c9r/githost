// The merge aspect's ops: the gate over the Domain's own rows, keeping mergeability current
// (merge/compute, coalesced per pull; merge/base pages a moved base's pulls), auto-merge, and the
// merge box the pull page reads. The merge itself is plat-actors' MergePath, which runs `gate`
// before the engine and PullsOps.recordMerged after, and is what merge/auto calls.
//
// Like the issues and pulls ops, these take Acting built by actingOf from the route's can() answer,
// and decide inside one transaction.
import * as ActsSql from "../acts/acts-sql.ts";
import * as Acts from "../acts/acts.ts";
import { HttpError } from "@githost/lib/http-error";
import * as ForksSql from "../forks/forks-sql.ts";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import {
  recordVersion,
  RESTORE_WINDOW_MS,
  sweepVersions,
} from "@githost/lib/versions";
import type * as Events from "../events/events.ts";
import * as RecordEvent from "../events/record.ts";
import * as IssuesOps from "../issues/issues-ops.ts";
import * as CiSql from "../ci/ci-sql.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import type * as Issues from "../issues/issues.ts";
import * as ProtectionSql from "../protection/protection-sql.ts";
import type * as Protection from "../protection/protection.ts";
import * as ProvenanceSql from "../provenance/provenance-sql.ts";
import * as PullsOps from "../pulls/pulls-ops.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import * as Pulls from "../pulls/pulls.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import type { Answer as CanAnswer } from "../repo/can.ts";
import { mostSpecific } from "../repo/patterns.ts";
import { recorded } from "../repo/acting.ts";
import type * as Repo from "../repo/repo.ts";
import * as StoredSql from "../stored/stored-sql.ts";
import { evaluate, type GateVerdicts } from "./merge-gate.ts";
import * as MergeSql from "./merge-sql.ts";
import type * as Merge from "./merge.ts";

/** Open pulls into a moved base that one merge/base step marks for a compute. */
const BASE_PAGE = 25;
/** Pulls with auto-merge at one head that a check finishing reconsiders. */
const AUTO_AT_HEAD = 20;

function notFound(message: string): never {
  throw new HttpError({ status: 404, type: "not-found", message });
}

function forbidden(message: string): never {
  throw new HttpError({ status: 403, type: "forbidden", message });
}

function invalid(message: string): never {
  throw new HttpError({ status: 422, type: "validation", message });
}

function fullRef(ref: string): string {
  return ref.startsWith("refs/") ? ref : "refs/heads/" + ref;
}

function pullSubject(number: number): Events.Subject {
  return { kind: "pull", id: String(number) };
}

// ---- the gate ----

/** The rule that applies to `baseRef`: the most specific matching pattern's, as can() matches. */
function ruleFor(
  sql: Repo.Context["sql"],
  baseRef: string,
): { readonly pattern: string; readonly rule: Protection.Rule } | null {
  const best = mostSpecific(fullRef(baseRef), ProtectionSql.list(sql));
  return best === null ? null : { pattern: best.pattern, rule: best.rule };
}

/** Who the gate is asked for, from can()'s answer for the pulls:merge action. */
function whoOf(
  acting: Issues.Acting | null,
  answer: CanAnswer | null,
): Merge.Who {
  return { acting, bypass: answer?.bypass != null };
}

/** The gate for pull `number`: rows only, no subrequests. */
function gate(
  access: Repo.ContextAccess,
  who: Merge.Who,
  number: number,
): Merge.Gate {
  const { sql } = access.context;
  const pull =
    PullsSql.selectRow(sql, number) ??
    notFound("pull request " + String(number) + " not found");
  const issue =
    IssuesSql.selectRow(sql, number) ??
    notFound("pull request " + String(number) + " not found");
  const protection = ruleFor(sql, pull.baseRef);
  const tip = RefsSql.select(sql, fullRef(pull.baseRef))?.oid ?? null;
  const check = MergeSql.selectCheck(sql, number);
  const opened = ActsSql.select(sql, pull.act);
  return evaluate({
    number,
    protection,
    pull: {
      author: issue.authorId,
      authorCountsAs: opened.roleFrom,
      runPeople: ActsSql.runPeopleOf(sql, opened),
      baseRef: pull.baseRef,
      head: pull.headOid,
      revision: pull.revision,
      draft: pull.draft !== 0,
    },
    code: ProvenanceSql.standsFor(sql, pull.headOid),
    tip,
    hasTipCode:
      tip !== null &&
      check?.base != null &&
      ProvenanceSql.sameCode(sql, check.base, tip),
    ...verdictsOf(sql, number),
    pusher: PullsSql.selectPusher(sql, number, pull.revision),
    // The rule's required contexts, each read exactly, and the other failing ones (CiSql).
    checks: CiSql.checkStates(
      sql,
      pull.headOid,
      protection?.rule.checks?.contexts ?? [],
      protection?.rule.checks?.runner ?? [],
    ),
    unresolvedThreads: PullsSql.countUnresolvedThreads(sql, number),
    check,
    who,
    headGone: PullsSql.headGoneWhy(sql, access.context.entity.repoId, number),
  });
}

/**
 * The gate's verdicts, at most PullsSql.MAX_VERDICTS reviewers'; past it, `verdictsCut` blocks the
 * merge rather than weighing part (a cut list could drop the review that requests changes).
 */
function verdictsOf(sql: Repo.Context["sql"], number: number): GateVerdicts {
  const all = PullsSql.selectVerdicts(sql, number);
  return {
    verdicts: all.slice(0, PullsSql.MAX_VERDICTS),
    verdictsCut: all.length > PullsSql.MAX_VERDICTS,
  };
}

// ---- mergeability ----

/** Queue merge/compute for `number` unless one is queued already. */
function requestCompute(
  access: Repo.ContextAccess,
  number: number,
  now: number,
): void {
  const { sql } = access.context;
  if (MergeSql.markCompute(sql, number, now))
    QueueSql.enqueue(
      sql,
      { type: "merge/compute", number },
      { priority: Queue.PRIORITY_BACKGROUND },
    );
}

/**
 * A base branch moved: page its open pulls into merge/compute (merge/base), never all at once. A walk
 * that hasn't started covers this move too, so a busy branch has one waiting.
 */
function baseMoved(
  access: Repo.ContextAccess,
  baseRef: string,
  now: number,
): void {
  QueueSql.ensure(
    access.context.sql,
    { type: "merge/base", baseRef, after: 0 },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: now },
  );
}

/** One merge/base step: the next BASE_PAGE open pulls into `baseRef`, and the rest as a next step. */
function baseStep(
  access: Repo.ContextAccess,
  baseRef: string,
  after: number,
  now: number,
): void {
  const { context } = access;
  context.storage.transactionSync(() => {
    const { sql } = context;
    const numbers = MergeSql.selectOpenPage(sql, baseRef, after, BASE_PAGE + 1);
    for (const n of numbers.slice(0, BASE_PAGE)) {
      // A pull closed or merged since it was listed leaves the list here (bounded by the page).
      const pull = PullsSql.selectRow(sql, n);
      const open =
        pull !== undefined &&
        pull.mergedAt === null &&
        IssuesSql.selectRow(sql, n)?.state === "open";
      if (open) requestCompute(access, n, now);
      else MergeSql.deleteOpen(sql, n);
    }
    const last = numbers[BASE_PAGE - 1];
    if (numbers.length > BASE_PAGE && last !== undefined)
      QueueSql.ensure(
        context.sql,
        { type: "merge/base", baseRef, after: last },
        { priority: Queue.PRIORITY_BACKGROUND },
      );
  });
}

/** What merge/compute asks the engine for pull `number`, or null when it's closed or merged. */
function computeParams(
  access: Repo.ContextAccess,
  number: number,
): {
  readonly head: Repo.Oid;
  readonly tip: Repo.Oid;
  readonly owners: boolean;
  /** The head is a fork's, not stored here: the engine counts what a merge would carry (forks.md, "Merge"). */
  readonly carry: boolean;
} | null {
  const { sql } = access.context;
  MergeSql.clearCompute(sql, number);
  const pull = PullsSql.selectRow(sql, number);
  const issue = IssuesSql.selectRow(sql, number);
  if (pull === undefined || issue === undefined || issue.state !== "open")
    return null;
  const tip = RefsSql.select(sql, fullRef(pull.baseRef))?.oid;
  if (tip === undefined) return null;
  return {
    head: pull.headOid,
    tip,
    // Always: the pull shows its code owners and asks them to review (docs/api/pulls.md "Code
    // owners"), whether or not the base's rule requires their approval.
    owners: true,
    carry:
      pull.headRepoId !== access.context.entity.repoId &&
      !ForksSql.holdsHead(sql, number, pull.headOid),
  };
}

/**
 * Record what the engine computed for (head, tip): the check, and the pull's facts. A head that
 * moved meanwhile is ignored (its own compute is queued). A clean result reconsiders auto-merge.
 */
function recordCheck(
  access: Repo.ContextAccess,
  number: number,
  check: Merge.Check,
  size: {
    /** Null when the engine stopped counting them (too far from the base). */
    readonly commits: number | null;
    readonly files: number;
    readonly additions: number;
    readonly deletions: number;
  } | null,
): boolean {
  const { context } = access;
  const pull = context.storage.transactionSync(() => {
    const row = PullsSql.selectRow(context.sql, number);
    if (row === undefined || row.headOid !== check.head) return undefined;
    // The base may have moved during the engine call too: its own compute is queued then.
    const tip = RefsSql.select(context.sql, fullRef(row.baseRef))?.oid;
    if (tip !== check.tip) return undefined;
    MergeSql.putCheck(context.sql, number, check);
    return row;
  });
  if (pull === undefined) return false;
  // The base holds every commit of the head: merged by a push, it keeps the size it merged with (a
  // count now would read "+0 −0 · 0 files" ever after, design-head's #68), not this one's zeros.
  const reached = size?.commits === 0;
  const pushed =
    reached && (pull.mergedAt !== null || mergedByPush(access, number, check));
  const merge = check.methods.merge.state;
  const rebase = check.methods.rebase.state;
  PullsOps.recordFacts(
    access,
    number,
    {
      head: check.head,
      mergeable:
        merge === "conflict"
          ? "conflicting"
          : merge === "unavailable"
            ? "unknown"
            : "clean",
      rebaseable: rebase === "unavailable" ? null : rebase !== "conflict",
      // A refusal counts nothing: what's known of this head stays (PullsSql.update forgets the
      // counts whenever the head or base changes).
      commits: size === null || pushed ? pull.commits : size.commits,
      additions: pushed ? pull.additions : (size?.additions ?? pull.additions),
      deletions: pushed ? pull.deletions : (size?.deletions ?? pull.deletions),
      changedFiles: pushed
        ? pull.changedFiles
        : (size?.files ?? pull.changedFiles),
    },
    check.at,
  );
  if (pushed) return true;
  if (MergeSql.selectAutoMerge(context.sql, number) !== null)
    requestAttempt(access, number, check.at);
  return true;
}

/**
 * The base already holds every commit of the head (the engine counted none to carry): someone pushed
 * it there themselves (a fast-forward, a merge made elsewhere, land.ts), or force-pushed the head to a
 * commit the base has. The pull is merged, as GitHub marks it, by whoever's push made the head
 * reachable, the later of the base's last move and the head's, at that push's time. Only while the
 * head and the base are still what was computed, in one transaction. False, and the pull stays open,
 * when they moved, when that push came before the pull was opened, or when githost made it for nobody.
 */
function mergedByPush(
  access: Repo.ContextAccess,
  number: number,
  check: Merge.Check,
): boolean {
  const { context } = access;
  return context.storage.transactionSync(() => {
    const sql = context.sql;
    const pull = PullsSql.selectRow(sql, number);
    const issue = IssuesSql.selectRow(sql, number);
    if (pull === undefined || issue === undefined || issue.state !== "open")
      return false;
    if (pull.headOid !== check.head || pull.mergedAt !== null) return false;
    const base = fullRef(pull.baseRef);
    if (RefsSql.select(sql, base)?.oid !== check.tip) return false;
    const baseMove = RefsSql.selectLastMove(sql, base, check.tip);
    // A fork's head moves in its own repository's log, not this one's.
    const headMove =
      pull.headRepoId === context.entity.repoId
        ? RefsSql.selectLastMove(sql, fullRef(pull.headRef), check.head)
        : undefined;
    const move =
      headMove !== undefined &&
      (baseMove === undefined || headMove.seq > baseMove.seq)
        ? headMove
        : baseMove;
    // Opened already reachable (no push since made it so), or moved by githost for nobody.
    if (move === undefined || move.at < issue.createdAt) return false;
    const by = move.by;
    if (by === undefined) return false;
    const acting: Issues.Acting = recorded({
      actor: by,
      // It pushed here, so it could write; what it is here otherwise isn't asked.
      role: "write",
      relation:
        by.accountId === context.entity.ownerId ? "owner" : "collaborator",
      act: ActsSql.select(sql, move.act),
    });
    PullsOps.recordMerged(
      access,
      acting,
      number,
      { at: move.at, by, oid: check.tip, method: "merge" },
      null,
    );
    merged(access, number);
    return true;
  });
}

// ---- what the pulls' routes and MergePath call, inside their cause's transaction ----

/** A pull opened, reopened or rebased onto `baseRef`: listed under its base, and computed. */
function opened(
  access: Repo.ContextAccess,
  number: number,
  baseRef: string,
  now: number,
): void {
  MergeSql.putOpen(access.context.sql, number, baseRef);
  requestCompute(access, number, now);
}

/** A pull closed: its auto-merge is turned off (githost's, so actor null) and it leaves the list. */
function closed(access: Repo.ContextAccess, number: number, now: number): void {
  access.context.storage.transactionSync(() => {
    disableAutoMerge(access, null, number, "the pull request was closed", now);
    MergeSql.deleteOpen(access.context.sql, number);
  });
}

/**
 * MergePath's apply, in its transaction, after recordMerged: the pull's auto-merge row (its job is
 * done, so no event) and its listing go.
 */
function merged(access: Repo.ContextAccess, number: number): void {
  MergeSql.deleteAutoMerge(access.context.sql, number);
  MergeSql.deleteOpen(access.context.sql, number);
}

/**
 * The push path's head move, in one transaction: the pull's new revision (PullsOps.moveHead), its
 * compute, and its auto-merge turned off when whoever pushed couldn't have landed it themselves
 * (GitHub's rule: someone without write access here), so nobody's commits ride another's merge past
 * what they may do. Ours besides: someone held to branches that leave the base out, and a proposal
 * that changes files its pusher may not. Its enabler's own push keeps it, since the merge asks what
 * they may do again.
 */
function headMoved(
  access: Repo.ContextAccess,
  by: Issues.Acting | null,
  move: PullsOps.HeadMove,
  now: number,
): void {
  access.context.storage.transactionSync(() => {
    PullsOps.moveHead(access, by, move, now);
    requestCompute(access, move.number, now);
    const auto = MergeSql.selectAutoMerge(access.context.sql, move.number);
    const pull = PullsSql.selectRow(access.context.sql, move.number);
    if (
      pull !== undefined &&
      auto !== null &&
      by?.actor.accountId !== auto.enabledBy.accountId &&
      !(
        by !== null &&
        IssuesOps.atLeast(by, "write") &&
        !move.pastPaths &&
        PullsOps.mayJudge(by, pull.baseRef)
      )
    )
      disableAutoMerge(
        access,
        null,
        move.number,
        "new commits were pushed by someone who can't merge it",
        now,
      );
  });
}

/** A review, a dismissal or a thread's resolution may have made pull `number` mergeable. */
function reconsider(
  access: Repo.ContextAccess,
  number: number,
  now: number,
): void {
  if (MergeSql.selectAutoMerge(access.context.sql, number) !== null)
    requestAttempt(access, number, now);
}

/** A Repo event about pull `number`, by whoever did it or by githost itself (null). */
function emitFor(
  access: Repo.ContextAccess,
  by: Pick<Issues.Acting, "actor" | "act"> | null,
  type: Events.Type,
  number: number,
  payload: { readonly [key: string]: Events.Json },
  now: number,
): void {
  RecordEvent.event(
    access.context,
    {
      type,
      actor: by?.actor ?? null,
      subject: pullSubject(number),
      payload,
    },
    now,
    {
      act: by === null ? Acts.NOBODY : ActsSql.put(access.context.sql, by.act),
    },
  );
}

// ---- auto-merge ----

/** Queue merge/auto for `number` unless one is queued already. */
function requestAttempt(
  access: Repo.ContextAccess,
  number: number,
  now: number,
): void {
  const { sql } = access.context;
  if (MergeSql.markAttempt(sql, number, now))
    QueueSql.enqueue(
      sql,
      { type: "merge/auto", number },
      { priority: Queue.PRIORITY_BACKGROUND },
    );
}

/**
 * A check changed at `head`: the pulls with auto-merge there are reconsidered, and the open pulls
 * there have their waiting-on refreshed (a failing required check waits on the author).
 */
function checksChanged(
  access: Repo.ContextAccess,
  head: Repo.Oid,
  now: number,
): void {
  for (const n of MergeSql.selectAutoMergeAtHead(
    access.context.sql,
    head,
    AUTO_AT_HEAD,
  ))
    requestAttempt(access, n, now);
  PullsOps.checksChanged(access, head, now);
}

/** Keep auto-merge's prior setting for `number` (null when it was off), and arm the sweep. */
function keep(
  access: Repo.ContextAccess,
  acting: Issues.Acting | null,
  number: number,
  prior: Pulls.AutoMerge | null,
  reason: string,
  now: number,
): void {
  const { sql } = access.context;
  const kept = recordVersion(sql, MergeSql.VERSIONS_TABLE, {
    thingId: "pull/" + String(number) + "/automerge",
    prior: JSON.stringify(prior),
    actor: acting?.actor.accountId,
    reason,
    at: now,
  });
  StoredSql.addStoredBytes(sql, kept.bytes);
  const due = now + RESTORE_WINDOW_MS;
  if (MergeSql.armSweep(sql, due))
    QueueSql.enqueue(
      sql,
      { type: "merge/sweep" },
      { priority: Queue.PRIORITY_BACKGROUND, scheduled: due },
    );
}

function timeline(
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

/**
 * PUT /pulls/:n/auto-merge: merge as `acting` once the gate clears. The repository must allow it,
 * the pull be open, and `acting` able to merge (write, which the route's can() checked).
 */
function enableAutoMerge(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  number: number,
  enable: Merge.AutoMergeEnable,
  now: number,
): Pulls.AutoMerge {
  const { context } = access;
  if (!context.entity.settings.allowAutoMerge)
    invalid(
      "auto-merge is turned off for this repository: an admin of it can turn it on, with allow_auto_merge set to true (PATCH /api/v3/repos/{owner}/{repo})",
    );
  if (!IssuesOps.atLeast(acting, "write"))
    forbidden("auto-merge needs write access");
  const auto: Pulls.AutoMerge = {
    enabledBy: acting.actor,
    method: enable.method,
    commitTitle: enable.commitTitle ?? null,
    commitMessage: enable.commitMessage ?? null,
  };
  context.storage.transactionSync(() => {
    const pull =
      PullsSql.selectRow(context.sql, number) ??
      notFound("pull request " + String(number) + " not found");
    const issue = IssuesSql.selectRow(context.sql, number);
    if (issue?.state !== "open" || pull.mergedAt !== null)
      invalid("this pull request is closed");
    const prior = MergeSql.selectAutoMerge(context.sql, number);
    keep(access, acting, number, prior, "enable", now);
    MergeSql.putAutoMerge(context.sql, number, auto, acting.act, now);
    timeline(
      access,
      acting,
      number,
      { event: "auto_merge_enabled", reason: null },
      "merge.auto_merge_enabled",
      now,
    );
    IssuesSql.update(context.sql, { number, updatedAt: now });
    requestAttempt(access, number, now);
  });
  return auto;
}

/**
 * Whether turning pull `number`'s auto-merge off is `acting`'s own to do: it's off, or they enabled
 * it, or the pull is theirs (main's rule). Anyone else needs to be able to merge into its base,
 * which the route asks can() (`mayMerge`).
 */
function autoMergeIsTheirs(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  number: number,
): boolean {
  const { sql } = access.context;
  const prior = MergeSql.selectAutoMerge(sql, number);
  const me = acting.actor.accountId;
  return (
    prior === null ||
    prior.enabledBy.accountId === me ||
    IssuesSql.selectRow(sql, number)?.authorId === me
  );
}

/**
 * DELETE /pulls/:n/auto-merge, or githost turning it off (`acting` null: the head moved under a
 * rule that dismisses, the pull closed, or its enabler was retired, `handedFrom`). Kept as a
 * version, so the page can offer it back. A no-op when it's off. A person turns it off when it's
 * theirs (autoMergeIsTheirs) or when they may merge (`mayMerge`, can()'s pulls:merge on the base).
 */
function disableAutoMerge(
  access: Repo.ContextAccess,
  acting: Issues.Acting | null,
  number: number,
  reason: string | null,
  now: number,
  mayMerge = false,
): void {
  const { context } = access;
  context.storage.transactionSync(() => {
    const prior = MergeSql.selectAutoMerge(context.sql, number);
    if (prior === null) return;
    if (
      acting !== null &&
      !mayMerge &&
      !autoMergeIsTheirs(access, acting, number)
    )
      forbidden(
        "only who enabled auto-merge, the author, or someone who may merge turns it off",
      );
    keep(access, acting, number, prior, "disable", now);
    MergeSql.deleteAutoMerge(context.sql, number);
    timeline(
      access,
      acting,
      number,
      { event: "auto_merge_disabled", reason },
      "merge.auto_merge_disabled",
      now,
    );
    IssuesSql.update(context.sql, { number, updatedAt: now });
  });
}

/**
 * Pull `number`'s auto-merge goes off because the agent that turned it on was stopped, and the agent
 * is told: it hears when it starts again, and it isn't turned back on then. A no-op when it's off.
 */
function standDownAutoMerge(
  access: Repo.ContextAccess,
  number: number,
  stopped: Issues.StoppedAgent,
  now: number,
): void {
  const { context } = access;
  context.storage.transactionSync(() => {
    const prior = MergeSql.selectAutoMerge(context.sql, number);
    if (prior === null) return;
    keep(access, null, number, prior, "stopped", now);
    MergeSql.deleteAutoMerge(context.sql, number);
    const data: Issues.EventData = {
      event: "auto_merge_disabled",
      reason: "the agent that turned it on was stopped",
      stopped,
    };
    IssuesSql.insertEvent(context.sql, number, null, data, now);
    emitFor(
      access,
      null,
      "merge.auto_merge_disabled",
      number,
      { ...data, tell: tellStopped(stopped) },
      now,
    );
    IssuesSql.update(context.sql, { number, updatedAt: now });
  });
}

/** Whom an event a stop made tells (notify): the agent, unless it's revoked or retired for good. */
function tellStopped(stopped: Issues.StoppedAgent): Events.Json {
  return stopped.by === null
    ? []
    : [{ accountId: stopped.accountId, reason: "state_change" }];
}

/** MergePath refused auto-merge (a push hook, or the enabler's path grants): it's turned off, with why. */
function autoMergeRefused(
  access: Repo.ContextAccess,
  number: number,
  refusal: Merge.Refusal,
  now: number,
): void {
  const reason =
    refusal.refused === "paths"
      ? refusal.reason
      : refusal.lines.length === 0
        ? null
        : refusal.lines.join("\n");
  const { context } = access;
  context.storage.transactionSync(() => {
    const prior = MergeSql.selectAutoMerge(context.sql, number);
    if (prior === null) return;
    keep(access, null, number, prior, "refused", now);
    MergeSql.deleteAutoMerge(context.sql, number);
    timeline(
      access,
      null,
      number,
      {
        event: "auto_merge_refused",
        reason,
      },
      "merge.auto_merge_refused",
      now,
    );
  });
}

/**
 * merge/auto's question: is pull `number` ready to merge as its auto-merge's enabler now? The
 * enabler's role is MergePath's to ask can() for; this asks the gate with no bypass (auto-merge
 * waits for the rule, as GitHub's does), so only `you`-scoped blockers of the enabler are left
 * to MergePath. Clears the attempt mark first, so a cause meanwhile queues another.
 */
function attemptDue(
  access: Repo.ContextAccess,
  number: number,
): { readonly auto: Pulls.AutoMerge; readonly gate: Merge.Gate } | null {
  const { sql } = access.context;
  MergeSql.clearAttempt(sql, number);
  const auto = MergeSql.selectAutoMerge(sql, number);
  if (auto === null) return null;
  const g = gate(access, { acting: null, bypass: false }, number);
  return g.mergeableState === "clean" || g.mergeableState === "unstable"
    ? { auto, gate: g }
    : null;
}

/**
 * merge/auto on a base with a merge queue: the auto-merge to enter it with, or null when it's off.
 * The queue's enqueue judges readiness itself.
 */
function attemptQueued(
  access: Repo.ContextAccess,
  number: number,
): Pulls.AutoMerge | null {
  const { sql } = access.context;
  MergeSql.clearAttempt(sql, number);
  return MergeSql.selectAutoMerge(sql, number);
}

// ---- the merge box ----

/** GET /pulls/:n: the stored pull with the merge aspect's part, its auto-merge and queue. */
function pullVal(access: Repo.ContextAccess, pull: Pulls.Stored): Pulls.Val {
  const { sql } = access.context;
  return {
    ...pull,
    autoMerge: MergeSql.selectAutoMerge(sql, pull.number),
    // The queue is stage 4's: no entry yet, but whether the base requires one is the rule's.
    queue: null,
    queueEntry: null,
    queueRequired: ruleFor(sql, pull.base.ref)?.rule.mergeQueue != null,
  };
}

/**
 * How pull `number` stands against its base's rule, the same for every reader (no bypass applied, as
 * GitHub's mergeStateStatus): the gate's state, and what its reviews come to where it requires some.
 */
function standing(access: Repo.ContextAccess, number: number): Pulls.Standing {
  const { sql } = access.context;
  const g = gate(access, { acting: null, bypass: false }, number);
  const row = PullsSql.selectRow(sql, number);
  return {
    mergeableState: g.mergeableState,
    decision:
      g.required === 0
        ? null
        : row?.decision === "changes_requested"
          ? "changes_requested"
          : g.approvals.length >= g.required
            ? "approved"
            : "review_required",
    rule:
      g.pattern === null ? null : { strict: g.strict, approvals: g.required },
  };
}

/**
 * Each listed pull's status (GET /pulls?status=true), at most Pulls.MAX_STATUS of them: its standing,
 * auto-merge, its head's checks as counts (null without checks:read) and its reviewers' verdicts.
 */
function listedStatus(
  access: Repo.ContextAccess,
  pulls: readonly Pulls.Stored[],
  checks: boolean,
): Pulls.ListedStatus[] {
  const { sql, entity } = access.context;
  return pulls.map((p) => ({
    ...standing(access, p.number),
    autoMerge: MergeSql.selectAutoMerge(sql, p.number),
    rollup: checks
      ? CiSql.selectRollup(sql, entity.repoId, p.head.oid, null, 0)
      : null,
    verdicts: PullsSql.selectReviewerVerdicts(
      sql,
      entity.repoId,
      p.number,
      Pulls.STATUS_VERDICTS,
    ),
  }));
}

function allowedMethods(entity: Repo.Context["entity"]): Pulls.MergeMethod[] {
  const s = entity.settings;
  return [
    ...(s.allowMergeCommit ? ["merge" as const] : []),
    ...(s.allowSquashMerge ? ["squash" as const] : []),
    ...(s.allowRebaseMerge ? ["rebase" as const] : []),
  ];
}

/** GET /pulls/:n/merge: the pull page's merge section for `who`. */
function mergeBox(
  access: Repo.ContextAccess,
  who: Merge.Who,
  number: number,
): Merge.MergeBox {
  const g = gate(access, who, number);
  const writer = who.acting !== null && IssuesOps.atLeast(who.acting, "write");
  return {
    gate: g,
    allowed: allowedMethods(access.context.entity),
    autoMerge: MergeSql.selectAutoMerge(access.context.sql, number),
    canMerge: writer && g.blockers.length === 0,
    canAutoMerge: writer && access.context.entity.settings.allowAutoMerge,
    codeOwners: ownersNow(access, number),
  };
}

/** The stored owners, when they're for the pull's current head and its base's current tip. */
function ownersNow(
  access: Repo.ContextAccess,
  number: number,
): Merge.Owners | null {
  const { sql } = access.context;
  const pull = PullsSql.selectRow(sql, number);
  const check = MergeSql.selectCheck(sql, number);
  if (pull === undefined || check === undefined || check.owners === null)
    return null;
  const tip = RefsSql.select(sql, fullRef(pull.baseRef))?.oid ?? null;
  return check.head === pull.headOid && check.tip === tip ? check.owners : null;
}

// ---- retention ----

const SWEEP_PAGE = 100;

/** merge/sweep's step: expired versions, bounded; the next due time, or null. */
function sweep(
  access: Repo.ContextAccess,
  now: number,
): { readonly bytes: number; readonly next: number | null } {
  const { context } = access;
  return context.storage.transactionSync(() => {
    const swept = sweepVersions(context.sql, MergeSql.VERSIONS_TABLE, now, {
      page: SWEEP_PAGE,
    });
    StoredSql.addStoredBytes(context.sql, -swept.bytes);
    const next = swept.more ? now : MergeSql.selectNextSweepDue(context.sql);
    MergeSql.setSweepDue(context.sql, next);
    if (next !== null)
      QueueSql.enqueue(
        context.sql,
        { type: "merge/sweep" },
        { priority: Queue.PRIORITY_BACKGROUND, scheduled: next },
      );
    return { bytes: swept.bytes, next };
  });
}

export {
  BASE_PAGE,
  ruleFor,
  emitFor,
  whoOf,
  gate,
  requestCompute,
  baseMoved,
  baseStep,
  computeParams,
  recordCheck,
  requestAttempt,
  checksChanged,
  enableAutoMerge,
  disableAutoMerge,
  standDownAutoMerge,
  tellStopped,
  autoMergeIsTheirs,
  autoMergeRefused,
  attemptDue,
  attemptQueued,
  mergeBox,
  standing,
  listedStatus,
  allowedMethods,
  pullVal,
  sweep,
  opened,
  closed,
  merged,
  headMoved,
  reconsider,
};
