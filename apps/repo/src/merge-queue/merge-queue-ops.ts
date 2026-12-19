// The merge queue's ops (ported from the gateway's pulls/queue.ts). A base's entries are ordered by
// seq; entry k's group is its head merged onto entry k-1's group (or the base's tip), built one at
// a time; the first entries land together, as many as the rule's max_entries_to_merge (at most
// MAX_LAND_TOGETHER a step), once each one's group passed its required checks. Everything here is
// sync SQL over at most MAX_ENTRIES rows; the steps that call out (merge-queue/build and /land) go
// through the queue's Path (plat-actors' MergePath) from the actor.
//
// `schedule` drives it and is idempotent: it starts at most one step, and every path that changes
// an entry ends in it, so it also arms the base's next deadline (check timeout, stalled step,
// minimum wait) as a scheduled merge-queue/tick. (The gateway armed its alarm on some paths only,
// so a build started from a check or a base move could stall unseen.)
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as CiDispatchOps from "../ci/ci-dispatch-ops.ts";
import * as CiSql from "../ci/ci-sql.ts";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Issues from "../issues/issues.ts";
import * as DecisionsOps from "../decisions/decisions-ops.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import * as MergeOps from "../merge/merge-ops.ts";
import * as MergeSql from "../merge/merge-sql.ts";
import type * as Merge from "../merge/merge.ts";
import type * as Protection from "../protection/protection.ts";
import * as ProvenanceSql from "../provenance/provenance-sql.ts";
import * as PullsActor from "../pulls/pulls-actor.ts";
import * as PullsOps from "../pulls/pulls-ops.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import * as Pulls from "../pulls/pulls.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import * as ReplicationOps from "../replication/replication-ops.ts";
import type * as Repo from "../repo/repo.ts";
import * as MergeQueueSql from "./merge-queue-sql.ts";
import type * as MergeQueue from "./merge-queue.ts";
import type * as Path from "./merge-queue-path.ts";
import {
  LAND_SUBREQUESTS,
  LAND_SUBREQUESTS_PER_ENTRY,
  MAX_LAND_TOGETHER,
} from "./queue-land.ts";
import { STEP_STALL_MS } from "./queue-stall.ts";

/** Failed builds of one group before its entry leaves (UNKNOWN_REMOVAL_REASON). */
const BUILD_ATTEMPTS = 3;
/** Entries one tick removes (failed or timed out) before it schedules the next. */
const TICK_PAGE = 10;
/** Conflicting paths a MERGE_CONFLICT removal names. */
const CONFLICT_PATHS = 5;

function fail(status: number, type: string, message: string): never {
  throw new HttpError({ status, type, message });
}

const refOf = (base: string): string => "refs/heads/" + base;

/** The group's ref: GitHub's gh-readonly-queue namespace. */
function groupRefOf(base: string, number: number, head: Repo.Oid): string {
  return `refs/heads/gh-readonly-queue/${base}/pr-${String(number)}-${head}`;
}

const METHODS: Readonly<
  Record<Protection.QueueConfig["method"], Pulls.MergeMethod>
> = { MERGE: "merge", SQUASH: "squash", REBASE: "rebase" };

interface QueueRule {
  readonly config: Protection.QueueConfig;
  /** The rule's required contexts: what a group waits for. */
  readonly contexts: readonly string[];
  /** Of those, the ones githost's runner must produce (CiSql.checkStates). */
  readonly runner: readonly string[];
}

/** The base's merge queue, from its protection rule, or null when it has none. */
function queueOf(sql: Repo.Context["sql"], base: string): QueueRule | null {
  const found = MergeOps.ruleFor(sql, base);
  const config = found?.rule.mergeQueue ?? null;
  if (found === null || config === null) return null;
  return {
    config,
    contexts: found.rule.checks?.contexts ?? [],
    runner: found.rule.checks?.runner ?? [],
  };
}

/** Whether pull `number`'s base merges through a queue. */
function hasQueue(sql: Repo.Context["sql"], baseRef: string): boolean {
  return queueOf(sql, baseRef) !== null;
}

/** A group that passed its required checks: its entry may land (mergeable), or is landing (locked). */
function passed(e: MergeQueue.Entry | undefined): boolean {
  return e?.state === "mergeable" || e?.state === "locked";
}

/**
 * Whether entry `i`, failed, broke its own group: it's first, or the group ahead of it passed. Groups
 * are cumulative (each holds every entry ahead of it), so while the group ahead is undecided the
 * failure may be that entry's: this one waits. It leaves (CI_FAILURE) once the group ahead passes,
 * and is rebuilt without the entry ahead once that one fails and leaves, as on GitHub. A flaky failure
 * of a group whose predecessor passed removes its entry the same way, as GitHub's does.
 */
function failedOwn(entries: readonly MergeQueue.Entry[], i: number): boolean {
  return entries[i]?.state === "failed" && (i === 0 || passed(entries[i - 1]));
}

/** Whether entry `i` failed while the group ahead of it is undecided: it waits for that one. */
function failedWaiting(
  entries: readonly MergeQueue.Entry[],
  i: number,
): boolean {
  return entries[i]?.state === "failed" && !failedOwn(entries, i);
}

function anyFailedOwn(entries: readonly MergeQueue.Entry[]): boolean {
  return entries.some((_, i) => failedOwn(entries, i));
}

// ---- reading ----

const API_STATE: Readonly<
  Record<MergeQueue.EntryState, MergeQueue.EntryVal["state"]>
> = {
  queued: "QUEUED",
  building: "QUEUED",
  awaiting_checks: "AWAITING_CHECKS",
  mergeable: "MERGEABLE",
  failed: "UNMERGEABLE",
  locked: "LOCKED",
};

/**
 * The group's required checks at its head (null before it's built): each of the rule's contexts
 * read exactly (CiSql.checkStates, one probe per context), and the verdict settle lands on.
 */
function groupChecksOf(
  sql: Repo.Context["sql"],
  e: MergeQueue.Entry,
  q: QueueRule | null,
): MergeQueue.GroupChecks | null {
  if (e.groupHead === null || q === null) return null;
  const required = new Set(q.contexts);
  const runner = new Set(q.runner);
  const states = CiSql.checkStates(sql, e.groupHead, q.contexts, q.runner);
  return {
    state: verdictOf(q.contexts, states),
    waiting: CiSql.jobsStarted(sql, e.groupHead, q.contexts).waiting,
    contexts: states
      .filter((c) => required.has(c.context))
      .map((c) => ({ ...c, runner: runner.has(c.context) })),
  };
}

function valOf(
  e: MergeQueue.Entry,
  position: number,
  headline: { readonly title: string; readonly author: Repo.Actor } | undefined,
  checks: MergeQueue.GroupChecks | null,
  waitingAhead: boolean,
): MergeQueue.EntryVal {
  return {
    number: e.number,
    title: headline?.title ?? null,
    author: headline?.author ?? null,
    base: e.base,
    position,
    state: API_STATE[e.state],
    enqueuer: e.enqueuer,
    jump: e.jump,
    enqueuedAt: e.enqueuedAt,
    head: e.head,
    group:
      e.groupBase !== null && e.groupHead !== null && e.groupRef !== null
        ? { base: e.groupBase, head: e.groupHead, ref: e.groupRef }
        : null,
    checks,
    waitingAhead,
  };
}

/** Pull `number`'s entry with its position, or null when it isn't queued. */
function entryVal(
  access: Repo.ContextAccess,
  number: number,
): MergeQueue.EntryVal | null {
  const { sql } = access.context;
  const e = MergeQueueSql.selectEntry(sql, number);
  if (e === undefined) return null;
  const entries = MergeQueueSql.selectBase(sql, e.base);
  const i = entries.findIndex((x) => x.number === number);
  return valOf(
    e,
    i + 1,
    IssuesSql.selectHeadlines(sql, [number]).get(number),
    groupChecksOf(sql, e, queueOf(sql, e.base)),
    failedWaiting(entries, i),
  );
}

/** A queue entry's state as a pull shows it. */
function pullState(e: MergeQueue.Entry): Pulls.QueueEntry["state"] {
  return shownState(e.state);
}

function shownState(s: MergeQueue.EntryState): Pulls.QueueEntry["state"] {
  return s === "queued"
    ? "queued"
    : s === "failed"
      ? "failed"
      : s === "locked"
        ? "landing"
        : "building";
}

/**
 * A step moved pull `number` from one shown state to another (queued, building, landing, failed)
 * without an event of its own: the Tenant's entry follows it. Entering and leaving the queue are
 * events (merge_queue.added and .removed), which send the entry themselves.
 */
function reshown(
  access: Repo.ContextAccess,
  number: number,
  now: number,
): void {
  ReplicationOps.recordReview(access.context, number, now);
}

/** GET /pulls' queue parts: where each listed pull stands in its base's queue, in one read. */
function listedEntries(
  access: Repo.ContextAccess,
  numbers: readonly number[],
): Map<number, Pulls.QueueEntry> {
  return new Map(
    MergeQueueSql.selectPositions(access.context.sql, numbers).map((e) => [
      e.number,
      { position: e.position, state: pullState(e), enqueuedAt: e.enqueuedAt },
    ]),
  );
}

/** Pulls.Val's queue part: where the pull stands, as the pull page shows it. */
function pullEntry(
  access: Repo.ContextAccess,
  number: number,
): Pulls.QueueEntry | null {
  const e = MergeQueueSql.selectEntry(access.context.sql, number);
  const val = e === undefined ? null : entryVal(access, number);
  if (e === undefined || val === null) return null;
  return {
    position: val.position,
    state: pullState(e),
    enqueuedAt: e.enqueuedAt,
  };
}

/** GET /merge-queue?branch=: the base's configuration and entries. */
function readQueue(
  access: Repo.ContextAccess,
  base: string,
): MergeQueue.QueueVal {
  const { sql } = access.context;
  const q = queueOf(sql, base);
  const entries = MergeQueueSql.selectBase(sql, base);
  const headlines = IssuesSql.selectHeadlines(
    sql,
    entries.map((e) => e.number),
  );
  return {
    base,
    configuration:
      q === null ? null : { ...q.config, requiredChecks: q.contexts },
    // Each built group's required checks: one probe per context, at most MAX_ENTRIES groups.
    entries: entries.map((e, i) =>
      valOf(
        e,
        i + 1,
        headlines.get(e.number),
        groupChecksOf(sql, e, q),
        failedWaiting(entries, i),
      ),
    ),
  };
}

// ---- the timeline ----

function said(
  access: Repo.ContextAccess,
  by: Pick<Issues.Acting, "actor" | "act"> | null,
  number: number,
  data: Issues.EventData,
  type: "merge_queue.added" | "merge_queue.removed",
  now: number,
  stopped?: Issues.StoppedAgent,
): void {
  IssuesSql.insertEvent(
    access.context.sql,
    number,
    by?.actor ?? null,
    data,
    now,
  );
  IssuesSql.update(access.context.sql, { number, updatedAt: now });
  MergeOps.emitFor(
    access,
    by,
    type,
    number,
    {
      ...data,
      ...(stopped === undefined ? {} : { tell: MergeOps.tellStopped(stopped) }),
    },
    now,
  );
}

// ---- entering and leaving ----

/**
 * Who enters a pull: the caller as can() answered (bypass decides a jump and skips what it may), or
 * an auto-merge's enabler (no bypass). The gate judges them as the merger.
 */
interface Enterer {
  readonly acting: Issues.Acting;
  readonly bypass: boolean;
  /** The pull's reviewers, as the Tenant just answered (merge-reviewers.ts). */
  readonly reviewers: Merge.Reviewers;
}

/**
 * The gate's blockers that don't keep a pull out of the queue: the queue itself decides them. A
 * pull's own required checks do keep it out, failing or not yet run at its head, as main refused
 * it; the group's checks then decide its landing (LANDING_SKIPS).
 */
const QUEUE_DECIDES: ReadonlySet<Merge.BlockerRule> = new Set([
  "merge_queue",
  "strict",
  "unknown",
]);

/**
 * PUT /pulls/:n/queue (or auto-merge as its enabler): the pull enters its base's queue at the back,
 * or the front for a jump. Idempotent: a pull already queued answers its entry.
 */
function enqueue(
  access: Repo.ContextAccess,
  path: Path.Path,
  by: Enterer,
  number: number,
  ask: MergeQueue.Enqueue,
  now: number,
): MergeQueue.EntryVal {
  const { context } = access;
  return context.storage.transactionSync(() => {
    const { sql } = context;
    const pull =
      PullsSql.selectRow(sql, number) ??
      fail(404, "not-found", "pull request " + String(number) + " not found");
    const issue = IssuesSql.selectRow(sql, number);
    if (pull.mergedAt !== null)
      fail(422, "validation", "this pull request is already merged");
    if (issue?.state !== "open")
      fail(422, "validation", "this pull request is closed");
    if (
      ask.expectedHead !== undefined &&
      !ProvenanceSql.sameCode(sql, ask.expectedHead, pull.headOid)
    )
      fail(
        409,
        "conflict",
        `the head moved: it's at ${pull.headOid}, not ${ask.expectedHead}`,
      );
    const existing = entryVal(access, number);
    if (existing !== null) return existing;
    const q = queueOf(sql, pull.baseRef);
    if (q === null)
      fail(422, "validation", `${pull.baseRef} has no merge queue`);
    if (q.config.grouping !== "ALLGREEN")
      fail(
        422,
        "validation",
        `${pull.baseRef}'s merge queue groups ${q.config.grouping}, which githost doesn't support: each entry lands on its own group's checks (ALLGREEN). Change the rule's grouping to ALLGREEN.`,
      );
    const jump = ask.jump === true;
    if (jump && !by.bypass)
      fail(
        403,
        "forbidden",
        `only someone who may bypass ${pull.baseRef}'s rule can jump its queue`,
      );
    const gate = MergeOps.gate(
      access,
      { acting: by.acting, bypass: by.bypass, reviewers: by.reviewers },
      number,
    );
    const blockers = gate.blockers.filter((b) => !QUEUE_DECIDES.has(b.rule));
    if (blockers.length > 0)
      fail(
        422,
        "validation",
        "not ready for the merge queue: " +
          blockers.map((b) => b.hint).join("; "),
      );
    if (MergeQueueSql.countBase(sql, pull.baseRef) >= MergeQueueSql.MAX_ENTRIES)
      fail(
        422,
        "validation",
        `${pull.baseRef}'s merge queue is full (${String(MergeQueueSql.MAX_ENTRIES)} entries)`,
      );
    const seq = MergeQueueSql.nextSeq(sql, pull.baseRef, jump);
    MergeQueueSql.insertEntry(sql, {
      number,
      base: pull.baseRef,
      seq,
      head: pull.headOid,
      enqueuer: by.acting.actor,
      act: by.acting.act,
      jump,
      at: now,
    });
    said(
      access,
      by.acting,
      number,
      { event: "added_to_merge_queue" },
      "merge_queue.added",
      now,
    );
    // A jump goes ahead of every group: each is rebuilt on top of it.
    if (jump) invalidateFrom(access, path, pull.baseRef, seq, now);
    schedule(access, pull.baseRef, now);
    return entryVal(access, number) ?? fail(500, "internal", "entry lost");
  });
}

interface Removal {
  readonly code: MergeQueue.Removal;
  readonly detail: string | null;
  /** Who removed it (DELETE /pulls/:n/queue), or null for the queue itself. */
  readonly by: Pick<Issues.Acting, "actor" | "act"> | null;
  /** Leave auto-merge on (a push, a base change, a merge outside the queue). */
  readonly keepAuto?: boolean | undefined;
  /** It leaves because the agent that entered it was stopped, which is told (MergeOps.tellStopped). */
  readonly stopped?: Issues.StoppedAgent | undefined;
}

/**
 * Pull `number` leaves its queue: its group and every group behind it are dropped (rebuilt on what
 * remains), and auto-merge, which entered it, is turned off with the reason unless `keepAuto`.
 * A no-op when it isn't queued.
 */
function remove(
  access: Repo.ContextAccess,
  path: Path.Path,
  number: number,
  removal: Removal,
  now: number,
): void {
  const { context } = access;
  context.storage.transactionSync(() => {
    const e = MergeQueueSql.selectEntry(context.sql, number);
    if (e === undefined) return;
    invalidateFrom(access, path, e.base, e.seq, now);
    MergeQueueSql.deleteEntry(context.sql, number);
    said(
      access,
      removal.by,
      number,
      {
        event: "removed_from_merge_queue",
        code: removal.code,
        detail: removal.detail,
        ...(removal.stopped === undefined ? {} : { stopped: removal.stopped }),
      },
      "merge_queue.removed",
      now,
      removal.stopped,
    );
    if (removal.keepAuto !== true)
      MergeOps.disableAutoMerge(
        access,
        null,
        number,
        `removed from the merge queue (${removal.code}${removal.detail === null ? "" : ": " + removal.detail})`,
        now,
      );
    schedule(access, e.base, now);
  });
}

/** Every group of `base` from `seq` back (all when null) is dropped and its entry queued again. */
function invalidateFrom(
  access: Repo.ContextAccess,
  path: Path.Path,
  base: string,
  seq: number | null,
  now: number,
): void {
  const { sql } = access.context;
  const entries = MergeQueueSql.selectBase(sql, base);
  const dropped = MergeQueueSql.invalidate(sql, base, seq);
  // Each entry queued again that showed otherwise: at most the queue's MAX_ENTRIES.
  for (const e of entries)
    if ((seq === null || e.seq >= seq) && shownState(e.state) !== "queued")
      reshown(access, e.number, now);
  // The refs go as each one's enqueuer wrote them, and the CI each group started is cancelled.
  for (const d of dropped) {
    const by = entries.find((e) => e.groupRef === d.ref)?.by;
    if (by !== undefined)
      path.writeRefs(access, [{ ref: d.ref, old: d.oid, new: null }], by);
    CiDispatchOps.groupGone(access, d.ref, now);
  }
}

// ---- the driver ----

/**
 * Start the next step of `base`'s queue, if any, and arm its next deadline. Lands the first entry
 * once it's mergeable; otherwise builds the first queued entry whose predecessor has a group, while
 * fewer than maxBuild groups are outstanding and no build runs. Holds while a failed entry waits for
 * its tick (which removes it), and the first group waits minWait for minMerge entries.
 */
function schedule(access: Repo.ContextAccess, base: string, now: number): void {
  const { sql } = access.context;
  const q = queueOf(sql, base);
  const entries = MergeQueueSql.selectBase(sql, base);
  if (entries.length === 0) return;
  start(access, q, base, entries, now);
  armNext(access, q, base, now);
}

function start(
  access: Repo.ContextAccess,
  q: QueueRule | null,
  base: string,
  entries: readonly MergeQueue.Entry[],
  now: number,
): void {
  const { sql } = access.context;
  if (q === null) return; // the tick clears a queue whose rule went
  if (anyFailedOwn(entries)) return; // the tick removes it first
  const first = entries[0];
  if (first === undefined) return;
  if (first.state === "mergeable") {
    // The first entries whose groups passed land together, in one step that the first one's
    // message carries (landAsks): each is locked, in order, while it lands.
    let locked = 0;
    for (const e of landRun(entries, q.config.maxMerge)) {
      if (
        !MergeQueueSql.setState(
          sql,
          e.number,
          e.gen,
          "mergeable",
          "locked",
          now,
        )
      )
        break;
      reshown(access, e.number, now);
      locked += 1;
    }
    if (locked > 0)
      step(access, {
        type: "merge-queue/land",
        number: first.number,
        gen: first.gen,
      });
    return;
  }
  if (entries.some((e) => e.state === "building" || e.state === "locked"))
    return;
  // Nothing builds behind a failure still to be judged: its entry leaves, or is rebuilt.
  if (entries.some((e) => e.state === "failed")) return;
  const outstanding = entries.filter((e) => e.state !== "queued").length;
  if (outstanding >= Math.max(1, q.config.maxBuild)) return;
  const i = entries.findIndex((e) => e.state === "queued");
  const next = entries[i];
  if (next === undefined) return;
  const prev = i > 0 ? entries[i - 1] : undefined;
  if (prev !== undefined && prev.groupHead === null) return;
  if (
    i === 0 &&
    q.config.minMerge > 1 &&
    entries.length < q.config.minMerge &&
    first.enqueuedAt + q.config.minWait * 60_000 > now
  )
    return;
  const onto = prev?.groupHead ?? RefsSql.select(sql, refOf(base))?.oid;
  if (onto === undefined) return;
  if (MergeQueueSql.markBuilding(sql, next.number, next.gen, onto, now)) {
    reshown(access, next.number, now);
    step(access, {
      type: "merge-queue/build",
      number: next.number,
      gen: next.gen,
    });
  }
}

/**
 * The first entries whose groups passed, in order, each built on the one ahead: what one landing
 * step takes, at most the rule's max_entries_to_merge and MAX_LAND_TOGETHER.
 */
function landRun(
  entries: readonly MergeQueue.Entry[],
  maxMerge: number,
): MergeQueue.Entry[] {
  const most = Math.min(Math.max(1, maxMerge), MAX_LAND_TOGETHER);
  const run: MergeQueue.Entry[] = [];
  for (const e of entries) {
    if (run.length >= most || e.state !== "mergeable") break;
    const ahead = run.at(-1);
    if (ahead !== undefined && e.groupBase !== ahead.groupHead) break;
    run.push(e);
  }
  return run;
}

function step(
  access: Repo.ContextAccess,
  message:
    | {
        readonly type: "merge-queue/build";
        readonly number: number;
        readonly gen: number;
      }
    | {
        readonly type: "merge-queue/land";
        readonly number: number;
        readonly gen: number;
      },
): void {
  QueueSql.enqueue(access.context.sql, message, {
    priority: Queue.PRIORITY_BACKGROUND,
  });
}

/**
 * When an entry awaiting its group's checks times out: the rule's timeout after the later of when it
 * began waiting and when the last of its jobs got a place. None while one of those jobs waits for a
 * place (the payer's places are full) or for its concurrency group: nobody is dropped for waiting
 * on a runner, and the queue page says so (GroupChecks.waiting). A placement arms the tick again
 * (jobsPlaced).
 */
function checksDue(
  sql: Repo.Context["sql"],
  q: QueueRule,
  e: MergeQueue.Entry,
): number | null {
  if (e.state !== "awaiting_checks" || e.checksAt === null) return null;
  const jobs = CiSql.jobsStarted(sql, e.groupHead ?? e.head, q.contexts);
  if (jobs.waiting) return null;
  return Math.max(e.checksAt, jobs.placedAt ?? 0) + q.config.timeout * 60_000;
}

/** The base's next deadline: a check timeout, a stalled step, the first group's minimum wait. */
function nextDeadline(
  sql: Repo.Context["sql"],
  q: QueueRule | null,
  entries: readonly MergeQueue.Entry[],
  baseGone: boolean,
  now: number,
): number | null {
  if (entries.length === 0) return null;
  if (q === null || baseGone || anyFailedOwn(entries)) return now;
  const times: number[] = [];
  const first = entries[0];
  for (const e of entries) {
    // One whose jobs wait for a runner is looked at again a timeout on: its placement arms the tick too.
    if (e.state === "awaiting_checks")
      times.push(checksDue(sql, q, e) ?? now + q.config.timeout * 60_000);
    // A landing stalls by its first entry: those locked behind it land in its step.
    if (
      (e.state === "building" || (e.state === "locked" && e === first)) &&
      e.stepAt !== null
    )
      times.push(e.stepAt + STEP_STALL_MS);
  }
  if (
    first !== undefined &&
    q.config.minMerge > 1 &&
    entries.every((e) => e.state === "queued")
  )
    times.push(first.enqueuedAt + q.config.minWait * 60_000);
  return times.length === 0 ? null : Math.min(...times);
}

function armNext(
  access: Repo.ContextAccess,
  q: QueueRule | null,
  base: string,
  now: number,
): void {
  const { sql } = access.context;
  const due = nextDeadline(
    sql,
    q,
    MergeQueueSql.selectBase(sql, base),
    RefsSql.select(sql, refOf(base)) === undefined,
    now,
  );
  if (due !== null && MergeQueueSql.armTick(sql, base, due, now))
    QueueSql.enqueue(
      sql,
      { type: "merge-queue/tick", base, due },
      { priority: Queue.PRIORITY_BACKGROUND, scheduled: due },
    );
}

// ---- a group built ----

/** merge-queue/build's ask: null when the step is stale (the entry moved on). */
function buildAsk(
  access: Repo.ContextAccess,
  ref: MergeQueue.StepRef,
): Path.GroupAsk | null {
  const { sql } = access.context;
  const e = MergeQueueSql.selectEntry(sql, ref.number);
  if (e?.gen !== ref.gen || e.state !== "building" || e.groupBase === null)
    return null;
  const q = queueOf(sql, e.base);
  const pull = PullsSql.selectRow(sql, e.number);
  if (q === null || pull === undefined) return null;
  const title = IssuesSql.selectRow(sql, e.number)?.title ?? "";
  const method = METHODS[q.config.method];
  return {
    number: e.number,
    base: e.base,
    onto: e.groupBase,
    head: e.head,
    method,
    message:
      method === "squash"
        ? `${title} (#${String(e.number)})`
        : `Merge pull request #${String(e.number)} from ${pull.topic === null ? pull.headRef : Pulls.proposalRef(e.number)}\n\n${title}\n\nMerged by the merge queue into ${e.base}.`,
    enqueuer: e.enqueuer,
    by: e.by,
  };
}

/** What the build answered: the group's ref and its checks, or the entry leaves, or another try. */
function built(
  access: Repo.ContextAccess,
  path: Path.Path,
  ref: MergeQueue.StepRef,
  answer: Path.GroupAnswer,
  now: number,
): void {
  const { context } = access;
  context.storage.transactionSync(() => {
    const { sql } = context;
    const e = MergeQueueSql.selectEntry(sql, ref.number);
    if (e?.gen !== ref.gen || e.state !== "building") return;
    if (answer.ok) {
      const groupRef = groupRefOf(e.base, e.number, e.head);
      path.writeRefs(
        access,
        [{ ref: groupRef, old: null, new: answer.oid }],
        { ...e.by, login: answer.login ?? e.by.login },
        // Judged here, in the write's transaction: `onto` may have stopped being a root meanwhile.
        answer.from,
      );
      MergeQueueSql.markBuilt(
        sql,
        e.number,
        e.gen,
        { head: answer.oid, ref: groupRef },
        now,
      );
      if (e.groupBase !== null)
        CiDispatchOps.groupBuilt(
          sql,
          {
            ref: groupRef,
            head: answer.oid,
            baseRef: refOf(e.base),
            baseSha: e.groupBase,
          },
          e.by,
          now,
        );
      settle(access, e.number, now);
      schedule(access, e.base, now);
      return;
    }
    if ("conflict" in answer) {
      remove(
        access,
        path,
        e.number,
        {
          code: "MERGE_CONFLICT",
          detail:
            "conflicts in " +
            answer.conflict.slice(0, CONFLICT_PATHS).join(", "),
          by: null,
        },
        now,
      );
      return;
    }
    if ("refused" in answer) {
      remove(
        access,
        path,
        e.number,
        {
          code: "BRANCH_PROTECTIONS",
          detail: answer.lines.join("\n"),
          by: null,
        },
        now,
      );
      return;
    }
    if (e.attempts + 1 >= BUILD_ATTEMPTS) {
      remove(
        access,
        path,
        e.number,
        {
          code: "UNKNOWN_REMOVAL_REASON",
          detail: "the group couldn't be built: " + answer.failed,
          by: null,
        },
        now,
      );
      return;
    }
    MergeQueueSql.markBuildFailed(sql, e.number, e.gen);
    reshown(access, e.number, now);
    schedule(access, e.base, now);
  });
}

// ---- checks ----

/** A group's verdict on the rule's required contexts at its head. */
function verdictOf(
  contexts: readonly string[],
  states: readonly Merge.CheckState[],
): "success" | "failure" | "pending" {
  if (contexts.length === 0) return "success";
  let pending = false;
  for (const c of contexts) {
    const s = states.find((x) => x.context === c)?.state;
    if (s === "failure") return "failure";
    if (s !== "success") pending = true;
  }
  return pending ? "pending" : "success";
}

/**
 * Settle an entry on its group's checks as they stand: waiting or mergeable (or, at landing,
 * locked) becomes mergeable, failed, or waiting again. A check that fails or reruns after the
 * group passed takes it back, so nothing lands on a verdict that no longer holds.
 */
function settle(access: Repo.ContextAccess, number: number, now: number): void {
  const { sql } = access.context;
  const e = MergeQueueSql.selectEntry(sql, number);
  if (e === undefined || e.groupHead === null) return;
  if (
    e.state !== "awaiting_checks" &&
    e.state !== "mergeable" &&
    e.state !== "locked"
  )
    return;
  const q = queueOf(sql, e.base);
  if (q === null) return;
  const verdict = verdictOf(
    q.contexts,
    CiSql.checkStates(sql, e.groupHead, q.contexts, q.runner),
  );
  const to: MergeQueue.EntryState =
    verdict === "success"
      ? e.state === "locked"
        ? "locked"
        : "mergeable"
      : verdict === "failure"
        ? "failed"
        : "awaiting_checks";
  if (
    to !== e.state &&
    MergeQueueSql.setState(sql, e.number, e.gen, e.state, to, e.stepAt) &&
    shownState(to) !== shownState(e.state)
  )
    reshown(access, e.number, now);
}

/**
 * A check changed at `oid` (the ci aspect calls this, in its transaction): queue groups there are
 * settled, and auto-merges at a head there reconsidered (MergeOps.checksChanged).
 */
function checksChanged(
  access: Repo.ContextAccess,
  path: Path.Path,
  oid: Repo.Oid,
  now: number,
): void {
  MergeOps.checksChanged(access, oid, now);
  const bases = new Set<string>();
  for (const e of MergeQueueSql.selectGroupsAt(access.context.sql, oid)) {
    settle(access, e.number, now);
    bases.add(e.base);
  }
  for (const base of bases) schedule(access, base, now);
}

// ---- the tick ----

/**
 * Jobs at `heads` just got their places (ci-pump-ops): a merge group there begins its check
 * timeout now (checksDue), so its base's tick is armed again. Reads only the groups at each head.
 */
function jobsPlaced(
  access: Repo.ContextAccess,
  heads: readonly Repo.Oid[],
  now: number,
): void {
  const { sql } = access.context;
  const bases = new Set<string>();
  for (const head of new Set(heads))
    for (const e of MergeQueueSql.selectGroupsAt(sql, head)) bases.add(e.base);
  for (const base of bases) armNext(access, queueOf(sql, base), base, now);
}

/**
 * merge-queue/tick: removes what can't land (the rule's queue gone, a failed group, a timed-out
 * one), a page at a time, queues a stalled step again, and schedules. Ignored unless it's the tick
 * due now for `base` (an earlier deadline superseded it).
 */
function tick(
  access: Repo.ContextAccess,
  path: Path.Path,
  base: string,
  due: number,
  now: number,
): void {
  const { context } = access;
  context.storage.transactionSync(() => {
    const { sql } = context;
    if (!MergeQueueSql.tickDue(sql, base, due)) return;
    MergeQueueSql.clearTick(sql, base);
    const q = queueOf(sql, base);
    const gone = RefsSql.select(sql, refOf(base)) === undefined;
    let removed = 0;
    // One timeout a tick: its removal rebuilds every group behind it, each judged again on its own
    // checks once rebuilt.
    let timedOut = false;
    for (const listed of MergeQueueSql.selectBase(sql, base)) {
      if (removed >= TICK_PAGE) break;
      // Each removal requeues the groups behind it, so judge each entry as it stands now.
      const current = MergeQueueSql.selectBase(sql, base);
      const i = current.findIndex((x) => x.number === listed.number);
      const e = current[i];
      if (e === undefined) continue;
      const removal: Removal | null =
        q === null || gone
          ? {
              code: "QUEUE_CLEARED",
              detail: gone
                ? `${base} was deleted`
                : `${base} no longer has a merge queue`,
              by: null,
            }
          : failedOwn(current, i)
            ? {
                code: "CI_FAILURE",
                detail: `required checks failed at ${(e.groupHead ?? e.head).slice(0, 8)}`,
                by: null,
              }
            : !timedOut && (checksDue(sql, q, e) ?? Infinity) <= now
              ? {
                  code: "CI_TIMEOUT",
                  detail: `required checks didn't finish within ${String(q.config.timeout)} minutes`,
                  by: null,
                }
              : null;
      if (removal !== null) {
        remove(access, path, e.number, removal, now);
        removed += 1;
        if (removal.code === "CI_TIMEOUT") timedOut = true;
      }
    }
    for (const listed of MergeQueueSql.selectBase(sql, base)) {
      // A removal above or in this loop resets the entries behind it: judge each as it is now.
      const e = MergeQueueSql.selectEntry(sql, listed.number);
      if (e === undefined || e.gen !== listed.gen || e.state !== listed.state)
        continue;
      // Locked behind the first entry, it lands in that one's step, which stalls (or not) for it.
      if (
        e.state === "locked" &&
        MergeQueueSql.selectBase(sql, base)[0]?.number !== e.number
      )
        continue;
      if (
        (e.state === "building" || e.state === "locked") &&
        e.stepAt !== null &&
        e.stepAt + STEP_STALL_MS <= now
      ) {
        // A step that keeps throwing (or keeps getting lost) has as many tries as a build.
        if (e.attempts + 1 >= BUILD_ATTEMPTS) {
          if (removed >= TICK_PAGE) continue;
          remove(
            access,
            path,
            e.number,
            {
              code: "UNKNOWN_REMOVAL_REASON",
              detail: `the queue's ${e.state === "building" ? "build" : "landing"} didn't finish after ${String(BUILD_ATTEMPTS)} tries`,
              by: null,
            },
            now,
          );
          removed += 1;
          continue;
        }
        MergeQueueSql.retryStep(sql, e.number, e.gen, now);
        step(access, {
          type:
            e.state === "building" ? "merge-queue/build" : "merge-queue/land",
          number: e.number,
          gen: e.gen,
        });
      }
    }
    // More to remove than a page: the next tick is due at once.
    if (removed >= TICK_PAGE && MergeQueueSql.armTick(sql, base, now, now))
      QueueSql.enqueue(
        sql,
        { type: "merge-queue/tick", base, due: now },
        { priority: Queue.PRIORITY_BACKGROUND },
      );
    schedule(access, base, now);
  });
}

// ---- landing ----

/**
 * merge-queue/land's asks: the first entry's (the message's, locked and first in its base), then each
 * locked behind it in order, built on the one ahead, at most MAX_LAND_TOGETHER. Empty when the step is
 * stale (the entry moved on).
 */
function landAsks(
  access: Repo.ContextAccess,
  ref: MergeQueue.StepRef,
): Path.LandAsk[] {
  const { sql } = access.context;
  const first = MergeQueueSql.selectEntry(sql, ref.number);
  if (first?.gen !== ref.gen || first.state !== "locked") return [];
  const q = queueOf(sql, first.base);
  if (q === null) return [];
  const asks: Path.LandAsk[] = [];
  for (const e of MergeQueueSql.selectBase(sql, first.base)) {
    if (
      asks.length >= MAX_LAND_TOGETHER ||
      e.state !== "locked" ||
      e.groupBase === null ||
      e.groupHead === null
    )
      break;
    const ahead = asks.at(-1);
    if (
      ahead === undefined
        ? e.number !== first.number
        : e.groupBase !== ahead.groupHead
    )
      break;
    asks.push({
      number: e.number,
      base: e.base,
      head: e.head,
      groupBase: e.groupBase,
      groupHead: e.groupHead,
      method: METHODS[q.config.method],
      enqueuer: e.enqueuer,
      by: e.by,
    });
  }
  return asks;
}

/** The gate's reason while code owners for the head and tip aren't known yet (merge-gate.ts). */
const OWNERS_PENDING = "code owners pending";

/** The gate's rules that still apply at landing: the queue settled checks and mergeability. */
const LANDING_SKIPS: ReadonlySet<Merge.BlockerRule> = new Set([
  ...QUEUE_DECIDES,
  "required_status_checks",
  "conflict",
]);

/**
 * Land after MergePath's prepare re-judged each enqueuer (`verdicts`, one per ask, in order; it stops
 * at the first refusal). In one transaction, each entry in turn: its pull checked again (merged, head
 * moved, the rule's reviews), and MergePath's apply moves the base from the entry's group base, which
 * is the group ahead's head, to its group's head, recording the merge. The first entry's base is
 * compared with the branch: moved, every group rebuilds and nothing lands. An entry that may not land
 * leaves, and those behind it, whose groups hold it, are rebuilt; one whose checks no longer pass stops
 * the run there, and those behind it are released to land in a later step. A write that finds the
 * base moved anyway throws, so the transaction lands none of them: never part of a run on a base it
 * wasn't built on.
 */
function land(
  access: Repo.ContextAccess,
  path: Path.Path,
  asks: readonly Path.LandAsk[],
  ref: MergeQueue.StepRef,
  verdicts: readonly Path.LandVerdict[],
  now: number,
): void {
  const { context } = access;
  context.storage.transactionSync(() => {
    const { sql } = context;
    const first = MergeQueueSql.selectEntry(sql, ref.number);
    if (first?.gen !== ref.gen || first.state !== "locked") return;
    const base = first.base;
    for (const [i, ask] of asks.entries()) {
      const verdict = verdicts[i];
      if (verdict === undefined) break;
      const outcome = landOne(access, path, ask, verdict, i === 0, now);
      if (outcome !== "landed") {
        if (outcome === "waiting") return;
        break;
      }
    }
    // Locked behind where the run stopped: back to wait for the next step, on its checks as they stand.
    for (const e of MergeQueueSql.selectBase(sql, base))
      if (
        e.state === "locked" &&
        MergeQueueSql.setState(
          sql,
          e.number,
          e.gen,
          "locked",
          "mergeable",
          null,
        )
      ) {
        settle(access, e.number, now);
        reshown(access, e.number, now);
      }
    schedule(access, base, now);
  });
}

/**
 * One entry of a landing, inside its transaction: "landed"; "stopped" when it didn't (it left, or its
 * checks no longer pass, or the base moved under the first); "waiting" when the first waits on code
 * owners for the base's new tip (merge/compute lands it again, computed).
 */
function landOne(
  access: Repo.ContextAccess,
  path: Path.Path,
  ask: Path.LandAsk,
  verdict: Path.LandVerdict,
  first: boolean,
  now: number,
): "landed" | "stopped" | "waiting" {
  const { sql } = access.context;
  const e = MergeQueueSql.selectEntry(sql, ask.number);
  if (e?.state !== "locked" || e.groupHead !== ask.groupHead) return "stopped";
  const leave = (code: MergeQueue.Removal, detail: string): "stopped" => {
    remove(access, path, e.number, { code, detail, by: null }, now);
    return "stopped";
  };
  const pull = PullsSql.selectRow(sql, e.number);
  if (pull === undefined || pull.mergedAt !== null)
    return leave("ALREADY_MERGED", "it was merged outside the queue");
  if (pull.headOid !== e.head)
    return leave("UNKNOWN_REMOVAL_REASON", "its head changed");
  if (!verdict.ok)
    return leave(
      "BRANCH_PROTECTIONS",
      `the enqueuer, who added it: ${verdict.reason}`,
    );
  // The group's checks as they stand now: one that failed or reran since it passed holds it.
  settle(access, e.number, now);
  if (MergeQueueSql.selectEntry(sql, e.number)?.state !== "locked")
    return "stopped";
  // Judged as the enqueuer, with the role and bypass MergePath's can() answered just now.
  const blockers = MergeOps.gate(
    access,
    {
      acting: verdict.acting,
      bypass: verdict.bypass,
      reviewers: verdict.reviewers,
    },
    e.number,
  ).blockers.filter((b) => !LANDING_SKIPS.has(b.rule));
  // Code owners not worked out for the base's new tip yet (the entry ahead just landed): the first
  // waits for merge/compute, which lands it again (computed), rather than leave; one behind it in a
  // run stops it there, and lands from its own step.
  if (
    blockers.length > 0 &&
    blockers.every(
      (b) =>
        b.rule === "require_code_owner_reviews" && b.reason === OWNERS_PENDING,
    )
  ) {
    if (!first) return "stopped";
    MergeOps.requestCompute(access, e.number, now);
    return "waiting";
  }
  if (blockers.length > 0)
    return leave("BRANCH_PROTECTIONS", blockers.map((b) => b.hint).join("; "));
  // Only the first can find the base elsewhere: each after it is built on the head the one ahead just wrote.
  if (first && RefsSql.select(sql, refOf(e.base))?.oid !== ask.groupBase) {
    invalidateFrom(access, path, e.base, null, now);
    return "stopped";
  }
  // The entry goes first, so the base's move finds the next group built on the new tip.
  MergeQueueSql.deleteEntry(sql, e.number);
  if (path.applyLand(access, ask) === "moved")
    throw new Error("the base moved inside the landing's transaction");
  MergeOps.merged(access, e.number);
  if (e.groupRef !== null) {
    path.writeRefs(
      access,
      [{ ref: e.groupRef, old: ask.groupHead, new: null }],
      e.by,
    );
    CiDispatchOps.groupGone(access, e.groupRef, now);
  }
  return "landed";
}

// ---- what the rest of the Domain calls ----

/**
 * A branch moved (RefsOps.apply, for refs/heads/* outside the queue's namespace): mergeability is
 * recomputed for its pulls (MergeOps.baseMoved), and its queue rebuilds on the new tip, or clears
 * when the branch was deleted.
 */
function baseMoved(
  access: Repo.ContextAccess,
  path: Path.Path,
  base: string,
  tip: Repo.Oid | null,
  now: number,
): void {
  MergeOps.baseMoved(access, base, now);
  const { sql } = access.context;
  const entries = MergeQueueSql.selectBase(sql, base);
  if (entries.length === 0) return;
  // Deleted: every group drops in one statement here, and the tick removes the entries a page at
  // a time (QUEUE_CLEARED), so the push's transaction doesn't grow with the queue.
  if (tip === null) {
    invalidateFrom(access, path, base, null, now);
    schedule(access, base, now);
    return;
  }
  const built = entries.find((e) => e.groupBase !== null);
  if (built !== undefined && built.groupBase !== tip)
    invalidateFrom(access, path, base, null, now);
  schedule(access, base, now);
}

/**
 * merge/compute recorded pull `number`'s mergeability: a landing that waited on it (code owners for
 * the new tip) goes again.
 */
function computed(
  access: Repo.ContextAccess,
  number: number,
  now: number,
): void {
  const { sql } = access.context;
  const e = MergeQueueSql.selectEntry(sql, number);
  if (e?.state !== "locked") return;
  MergeQueueSql.retryStep(sql, e.number, e.gen, now, false);
  step(access, { type: "merge-queue/land", number: e.number, gen: e.gen });
}

/**
 * The base's protection rule changed (ProtectionOps, in its transaction): every built group is
 * settled again on the rule's required contexts as they now stand, and the queue scheduled (a queue
 * the rule dropped is cleared by its tick).
 */
function ruleChanged(
  access: Repo.ContextAccess,
  base: string,
  now: number,
): void {
  for (const e of MergeQueueSql.selectBase(access.context.sql, base))
    settle(access, e.number, now);
  schedule(access, base, now);
}

/**
 * The push path's head move (pushedHead, from RefsOps.apply): the pull's new revision, its
 * compute and auto-merge (MergeOps.headMoved), and it leaves the queue, which merges only the head
 * it entered with (auto-merge, if it stays on, enters it again).
 */
function headMoved(
  access: Repo.ContextAccess,
  path: Path.Path,
  by: Issues.Acting | null,
  move: PullsOps.HeadMove,
  now: number,
): void {
  access.context.storage.transactionSync(() => {
    MergeOps.headMoved(access, by, move, now);
    // A merge decision approved another head: it opens again for its holder.
    DecisionsOps.changed(access, move.number, "the head moved", now);
    remove(
      access,
      path,
      move.number,
      {
        code: "UNKNOWN_REMOVAL_REASON",
        detail: "new commits were pushed",
        by: null,
        keepAuto: true,
      },
      now,
    );
  });
}

/**
 * Pull `number`'s head gained an issue or a comment and no code: its approvals, checks, auto-merge,
 * merge decision and place in the queue stay. Its group, if it has one, is built again on the new
 * head: landing the old one would leave the comment off the base.
 */
function headFollowed(
  access: Repo.ContextAccess,
  path: Path.Path,
  number: number,
  head: Repo.Oid,
  now: number,
): void {
  access.context.storage.transactionSync(() => {
    const { sql } = access.context;
    PullsOps.followHead(access, number, head, now);
    MergeOps.requestCompute(access, number, now);
    const e = MergeQueueSql.selectEntry(sql, number);
    if (e === undefined) return;
    MergeQueueSql.setHead(sql, number, head);
    invalidateFrom(access, path, e.base, e.seq, now);
    schedule(access, e.base, now);
  });
}

/**
 * A ref write moved branch `branch` (RefsOps.apply, in its transaction): each open pull headed there
 * follows it (headMoved), at most PullsOps.MAX_TRACKING, the most a branch may head. The comments
 * the push outdates wait for the engine's paths, one pulls/outdate message for them all. A deleted
 * branch moves no head: its pulls keep their last one. Synchronous, no subrequest. `headRepoId`: a
 * fork's, when its push reached here through forks/synchronized. `follows`: the pulls that follow
 * it (forks/follow: those whose author reads the head); null, every one.
 */
function pushedHead(
  access: Repo.ContextAccess,
  path: Path.Path,
  by: Issues.Acting | null,
  push: MergeQueue.HeadPush,
  now: number,
  headRepoId: number = access.context.entity.repoId,
  follows: ReadonlySet<number> | null = null,
): void {
  const { sql } = access.context;
  const moved: number[] = [];
  for (const number of PullsSql.selectOpenPullsWithHead(
    sql,
    headRepoId,
    push.branch,
    PullsOps.MAX_TRACKING,
  )) {
    if (follows !== null && !follows.has(number)) continue;
    const row = PullsSql.selectRow(sql, number);
    if (row === undefined || row.headOid === push.after) continue;
    if (push.quiet === true && row.headOid === push.before) {
      headFollowed(access, path, number, push.after, now);
      moved.push(number);
      continue;
    }
    headMoved(
      access,
      path,
      by,
      {
        number,
        head: push.after,
        base: row.baseOid,
        forced: push.forced,
        act: push.act,
        pastPaths: false,
        changedPaths: [],
        keepApprovals:
          MergeOps.ruleFor(sql, row.baseRef)?.rule.reviews?.dismissStale !==
          true,
      },
      now,
    );
    moved.push(number);
  }
  PullsActor.enqueueOutdate(access.context, {
    numbers: moved,
    before: push.before,
    after: push.after,
    forced: push.forced,
    at: now,
  });
}

/**
 * A pull's edit, in its transaction (the PATCH routes): closing turns auto-merge off and takes it
 * out of the queue; turning it draft or moving its base takes it out; a new base reopens its
 * approved merge decision, and keeps auto-merge only when its enabler moved it; reopening or a new base lists it for mergeability and computes it.
 */
function pullEdited(
  access: Repo.ContextAccess,
  path: Path.Path,
  number: number,
  change: {
    readonly state?: "open" | "closed" | undefined;
    readonly draft?: boolean | undefined;
    /** Who gave it another base, when it got one. */
    readonly baseBy?: Repo.AccountId | undefined;
  },
  baseRef: string,
  now: number,
): void {
  const { sql } = access.context;
  const leave = (detail: string, keepAuto: boolean): void => {
    remove(
      access,
      path,
      number,
      { code: "MANUAL", detail, by: null, keepAuto },
      now,
    );
  };
  if (change.state === "closed") {
    leave("the pull request was closed", false);
    MergeOps.closed(access, number, now);
    return;
  }
  if (change.draft === true) {
    leave("it was converted to a draft", false);
    // Queued or not: a draft's auto-merge is off, re-armed once it's ready (main's rule).
    MergeOps.disableAutoMerge(
      access,
      null,
      number,
      "the pull request was converted to a draft",
      now,
    );
  }
  if (change.baseBy !== undefined) {
    leave("its base changed", true);
    DecisionsOps.changed(access, number, "the base changed", now);
    const auto = MergeSql.selectAutoMerge(sql, number);
    if (auto !== null && auto.enabledBy.accountId !== change.baseBy)
      MergeOps.disableAutoMerge(
        access,
        null,
        number,
        "the base was changed by someone other than its enabler",
        now,
      );
  }
  if (change.state === "open" || change.baseBy !== undefined)
    MergeOps.opened(access, number, baseRef, now);
}

/** GET /pulls/:n: the stored pull with the merge aspects' parts (auto-merge, queue). */
function pullVal(access: Repo.ContextAccess, pull: Pulls.Stored): Pulls.Val {
  return {
    ...MergeOps.pullVal(access, pull),
    queue: pullEntry(access, pull.number),
    queueEntry: entryVal(access, pull.number),
  };
}

export type { Enterer, Removal as RemovalAsk };
export {
  listedEntries,
  STEP_STALL_MS,
  BUILD_ATTEMPTS,
  groupRefOf,
  queueOf,
  hasQueue,
  entryVal,
  pullEntry,
  readQueue,
  enqueue,
  remove,
  schedule,
  nextDeadline,
  buildAsk,
  built,
  verdictOf,
  settle,
  checksChanged,
  jobsPlaced,
  tick,
  landAsks,
  MAX_LAND_TOGETHER,
  LAND_SUBREQUESTS_PER_ENTRY,
  LAND_SUBREQUESTS,
  land,
  baseMoved,
  computed,
  ruleChanged,
  headMoved,
  pushedHead,
  pullEdited,
  pullVal,
};
