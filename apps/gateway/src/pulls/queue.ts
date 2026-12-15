// The merge queue (docs/api/pulls.md "Merge queue"; program projects/collab/notebooks/queue.md): GitHub's
// shapes. A branch whose protection rule has `merge_queue` merges only through it. A pull request
// enters (enablePullRequestAutoMerge once it's ready, or enqueuePullRequest), and each entry, in
// order, gets a group: the commit that merging it onto the group ahead of it (or onto the base's
// tip) makes, on refs/heads/gh-readonly-queue/<base>/pr-<n>-<head>, announced as merge_group
// checks_requested. When the base's required checks pass at the group's head and every entry
// ahead has landed, the base fast-forwards to it (compare-and-swap) and the pull request is
// merged. An entry that fails leaves; the groups behind it are destroyed (invalidated) and
// rebuilt without it.
//
// Everything here runs inside the Repo DO, on its own tables, with no subrequests. What needs the
// engine or an authorization goes out as one `collab.queue` event per step for collab's queue
// consumer (pulls/consumer.ts), one entry per envelope:
// - build: merge one entry onto the group ahead (Repo DO 1, engine 1, Repo DO 1);
// - land: fast-forward the base to one entry's group (Repo DO 1 ‖ authorizeAs 3, Repo DO 1);
// - enqueue: auto-merge found a pull request ready (Repo DO 1);
// - tick: CI saw a group fail; the Repo DO removes it, which writes refs (Repo DO 1).
// No step loops over the queue: each touches one entry, and the DO's bookkeeping is bounded by
// MAX_ENTRIES rows.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { ChainLink } from "../auth/can";
import type { Actor } from "../repo";
import type { Kind } from "../directory/directory";
import { ensureSchema as ensureCi, requiredChecksState } from "../ci/store";
import { actorOf, emit as emitRaw } from "../events/emit";
import {
  actingFor,
  mustIssue,
  record,
  refuse,
  timeline,
} from "../issues/store";
import { ZERO_ID } from "../wire";
import { STEP_STALL_MS } from "./queue-stall";
import { gate, ruleFor, type Blocker } from "./gate";
import { runnerContexts, type QueueConfig } from "./protection";
import type { MergeMethod, PullDb } from "./store";

/** Most entries one base's queue holds (and so the most rows any step reads). */
export const MAX_ENTRIES = 100;
/** Engine attempts at building one group before the entry leaves. */
export const BUILD_ATTEMPTS = 3;
export const QUEUE_PREFIX = "refs/heads/gh-readonly-queue/";

export { STEP_STALL_MS };

// The table: apps/gateway/migrations/queue/0001-merge-queue.sql (Repo DO aspect "queue").

/**
 * queued: waiting for its group; building: the engine is merging it; awaiting_checks: its group
 * exists and checks were requested; mergeable: they passed; failed: one failed (it leaves at the
 * next tick); locked: landing.
 */
export type EntryState =
  | "queued"
  | "building"
  | "awaiting_checks"
  | "mergeable"
  | "failed"
  | "locked";

export type Entry = {
  pull: number;
  base: string;
  seq: number;
  head: string;
  state: EntryState;
  enqueuer: string;
  enqueuer_kind: string;
  enqueuer_id: number | null;
  /** A Bot enqueuer's owner (queue/2), and its chain as JSON: null for a person, and on older rows. */
  enqueuer_owner: string | null;
  enqueuer_owner_id: number | null;
  enqueuer_owner_type: "User" | "Bot" | "Organization" | null;
  enqueuer_chain: string | null;
  admin: number;
  jump: number;
  enqueued_at: number;
  gen: number;
  attempts: number;
  group_base: string | null;
  group_head: string | null;
  group_ref: string | null;
  group_commit: string | null;
  checks_at: number | null;
  /** When its build or land step went out. */
  step_at: number | null;
};

/** GitHub's dequeue reasons (pull_request.dequeued `reason`, RemovedFromMergeQueueEvent). */
export type RemovalReason =
  | "UNKNOWN_REMOVAL_REASON"
  | "MANUAL"
  | "MERGE_CONFLICT"
  | "CI_FAILURE"
  | "CI_TIMEOUT"
  | "ALREADY_MERGED"
  | "QUEUE_CLEARED"
  | "BRANCH_PROTECTIONS";

/** The `collab.queue` step events (pulls/consumer.ts). */
export type QueueStep =
  | { op: "build" | "land"; number: number; gen: number; base: string }
  | { op: "enqueue"; number: number; head: string }
  | { op: "tick"; base: string };

const branch = (ref: string) => ref.replace(/^refs\/heads\//, "");

/** The merge queue configured for `base`, with the rule's required checks, or undefined. */
export function queueOf(
  sql: SqlStorage,
  base: string,
):
  | {
      config: QueueConfig;
      contexts: string[];
      runner: ReadonlySet<string>;
    }
  | undefined {
  const r = ruleFor(sql, base)?.rule;
  if (r === undefined || r.mergeQueue === null) return undefined;
  return {
    config: r.mergeQueue,
    contexts: r.checks?.contexts ?? [],
    runner: runnerContexts(r.checks),
  };
}

const COLS =
  "pull, base, seq, head, state, enqueuer, enqueuer_kind, enqueuer_id, enqueuer_owner, enqueuer_owner_id, enqueuer_owner_type, enqueuer_chain, admin, jump, enqueued_at, gen, attempts, group_base, group_head, group_ref, group_commit, checks_at, step_at";

/** Pull request `n`'s entry, or undefined when it isn't queued. */
export function entryOf(sql: SqlStorage, n: number): Entry | undefined {
  try {
    return sql
      .exec<Entry>(`SELECT ${COLS} FROM queue_entries WHERE pull = ?`, n)
      .toArray()[0];
  } catch {
    return undefined; // no queue table (a DO before the migration ran: never in practice)
  }
}

/** A base's entries in order (at most MAX_ENTRIES). */
export function entriesOf(sql: SqlStorage, base: string): Entry[] {
  return sql
    .exec<Entry>(
      `SELECT ${COLS} FROM queue_entries WHERE base = ? ORDER BY seq LIMIT ${MAX_ENTRIES}`,
      base,
    )
    .toArray();
}

const cur = (sql: SqlStorage, ref: string) =>
  sql
    .exec<{ oid: string }>("SELECT oid FROM refs WHERE name = ?", ref)
    .toArray()[0]?.oid ?? ZERO_ID;
const repoName = (sql: SqlStorage) =>
  sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = 'name'").toArray()[0]
    ?.v ?? "";

/** The enqueuer, who every write the queue makes for an entry is attributed to. */
export function enqueuerOf(sql: SqlStorage, e: Entry): Actor {
  return {
    repo: repoName(sql),
    name: e.enqueuer,
    kind: e.enqueuer_kind as Kind,
    ...(e.enqueuer_id !== null ? { id: e.enqueuer_id } : {}),
    // For whom, as kept at enqueue: the queue's refs and merge are credited as the enqueue was.
    ...(e.enqueuer_owner !== null
      ? {
          owner: e.enqueuer_owner,
          ownerId: e.enqueuer_owner_id,
          ownerType: e.enqueuer_owner_type,
        }
      : {}),
    ...(e.enqueuer_chain !== null
      ? { chain: JSON.parse(e.enqueuer_chain) as ChainLink[] }
      : {}),
  };
}

function emitStep(
  sql: SqlStorage,
  e: Pick<Entry, "enqueuer" | "enqueuer_kind" | "enqueuer_id">,
  step: QueueStep,
  now: number,
): void {
  emitRaw(sql, {
    type: "collab.queue",
    action: step.op,
    actor: actorOf(e.enqueuer, e.enqueuer_kind, e.enqueuer_id ?? null),
    payload: step,
    at: now,
  });
}

/** The group's ref: GitHub's name, with the pull request's head. */
export const groupRef = (base: string, n: number, head: string) =>
  `${QUEUE_PREFIX}${branch(base)}/pr-${n}-${head}`;

/** GitHub's `merge_group` object for an entry's group. */
export function mergeGroupJson(e: Entry) {
  return {
    head_sha: e.group_head,
    head_ref: e.group_ref,
    base_sha: e.group_base,
    base_ref: e.base,
    // group_commit holds the headCommit that `built` stored.
    head_commit:
      e.group_commit !== null
        ? (JSON.parse(e.group_commit) as ReturnType<typeof headCommit>)
        : { id: e.group_head },
  };
}

/**
 * What blocks pull request `n` from entering the queue for `who` (the gate, but for the queue's
 * own rule and strict), or undefined when there's no such pull request.
 */
export function enqueueBlockers(
  sql: SqlStorage,
  n: number,
  who: { name: string; admin: boolean; teams?: readonly string[] | undefined },
  base: string,
): Blocker[] | undefined {
  const tip = cur(sql, base);
  const g = gate(sql, n, who, tip === ZERO_ID ? null : tip);
  return g?.blockers.filter(
    (b) => b.rule !== "merge_queue" && b.rule !== "strict",
  );
}

/** May `name` jump `base`'s queue: an admin where admins aren't enforced, or on its bypass list. */
function mayJump(
  sql: SqlStorage,
  base: string,
  name: string,
  o: { admin: boolean; teams?: readonly string[] | undefined },
): boolean {
  const rule = ruleFor(sql, base)?.rule;
  if (rule === undefined) return false;
  return (
    (o.admin && !rule.enforceAdmins) ||
    rule.bypass.some((b) => b.toLowerCase() === name.toLowerCase()) ||
    rule.bypassTeams.some((t) => o.teams?.includes(String(t.id)) === true)
  );
}

// ---- entering and leaving ----

export interface EnqueueOpts {
  /** expectedHeadOid: refuse when the head has moved on. Undefined: no expectation. */
  expected?: string | undefined;
  jump?: boolean | undefined;
  admin: boolean;
  /** The enqueuer's teams in the owner org (ids), for bypass teams. */
  teams?: string[] | undefined;
  id: number | null;
}

/** Add pull request `n` to its base's queue as `a` (who may merge into it). Idempotent: its entry, with its position. */
export function enqueue(
  db: PullDb,
  a: Actor,
  n: number,
  o: EnqueueOpts,
  now: number,
): Entry & { position: number } {
  const issue = mustIssue(db.sql, n);
  const r = db.sql
    .exec<{ state: string; draft: number; head: string; target: string }>(
      "SELECT state, draft, head, target FROM reviews WHERE id = ?",
      n,
    )
    .toArray()[0];
  if (issue.pull !== 1 || r === undefined)
    return refuse(404, "pull request not found");
  if (r.state === "merged") refuse(422, "Pull request is already merged");
  if (issue.state === "closed") refuse(422, "Pull request is closed");
  if (o.expected !== undefined && o.expected !== r.head)
    refuse(
      409,
      `Head branch was modified: the head is ${r.head}, not ${o.expected}`,
    );
  const existing = entryOf(db.sql, n);
  if (existing !== undefined) return positioned(db.sql, existing);
  const q = queueOf(db.sql, r.target);
  if (q === undefined)
    refuse(
      422,
      `${branch(r.target)} has no merge queue: merge the pull request instead`,
    );
  // Jumping puts it ahead of everyone and rebuilds every group behind it: as on GitHub, only for
  // those who may bypass the branch's rule (an admin where admins aren't enforced, or the bypass
  // list's users and teams), never for any writer.
  if (o.jump === true && !mayJump(db.sql, r.target, a.name, o))
    refuse(
      403,
      `jumping the ${branch(r.target)} merge queue is for those who may bypass its protection: enter it in line instead`,
    );
  const blockers =
    enqueueBlockers(
      db.sql,
      n,
      { name: a.name, admin: o.admin, teams: o.teams ?? [] },
      r.target,
    ) ?? [];
  if (blockers.length > 0)
    refuse(
      422,
      `Pull request is not ready for the merge queue: ${blockers.map((b) => b.hint).join("; ")}`,
    );
  const count = db.sql
    .exec<{ c: number; lo: number | null; hi: number | null }>(
      "SELECT COUNT(*) AS c, MIN(seq) AS lo, MAX(seq) AS hi FROM queue_entries WHERE base = ?",
      r.target,
    )
    .one();
  if (count.c >= MAX_ENTRIES)
    refuse(
      422,
      `the merge queue for ${branch(r.target)} is full (${MAX_ENTRIES} entries): try again once some land`,
    );
  const jump = o.jump === true;
  const acting = actingFor(a);
  const seq = jump ? (count.lo ?? 1) - 1 : (count.hi ?? 0) + 1;
  db.sql.exec(
    "INSERT INTO queue_entries (pull, base, seq, head, state, enqueuer, enqueuer_kind, enqueuer_id, admin, jump, enqueued_at, enqueuer_owner, enqueuer_owner_id, enqueuer_owner_type, enqueuer_chain) VALUES (?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    n,
    r.target,
    seq,
    r.head,
    a.name,
    a.kind,
    o.id ?? a.id ?? null,
    o.admin ? 1 : 0,
    jump ? 1 : 0,
    now,
    acting.owner ?? null,
    acting.ownerId ?? null,
    acting.ownerType ?? null,
    acting.chain === undefined ? null : JSON.stringify(acting.chain),
  );
  db.sql.exec("UPDATE reviews SET dirty = dirty + 1 WHERE id = ?", n);
  timeline(db, a, n, "added_to_merge_queue", { enqueuer: a.name }, now);
  record(db, a, issue, "pull_request", "enqueued", {}, now, {
    timeline: false,
  });
  // Jumping the queue puts it ahead of every group: those are rebuilt on top of it.
  if (jump) invalidateFrom(db, r.target, seq, now);
  schedule(db.sql, r.target, now);
  // Read back: schedule may have started its build.
  return (
    entryWithPosition(db.sql, n) ??
    refuse(404, "pull request is not in a merge queue")
  );
}

/**
 * Take pull request `n` out of its queue, saying why; false if it wasn't queued. `a`: who did,
 * or whose act did. A removal also turns its auto-merge off, so it doesn't re-enter at once on
 * the same head; `keepAuto` (a new head) leaves it on, so the new head enters once it's ready.
 */
export function dequeue(
  db: PullDb,
  a: Actor | null,
  n: number,
  reason: RemovalReason,
  now: number,
  detail: string | null = null,
  keepAuto = false,
): boolean {
  const e = entryOf(db.sql, n);
  if (e === undefined) return false;
  remove(db, a, e, reason, now, detail, keepAuto);
  schedule(db.sql, e.base, now);
  return true;
}

function remove(
  db: PullDb,
  by: Actor | null,
  e: Entry,
  reason: RemovalReason,
  now: number,
  detail: string | null,
  keepAuto = false,
): void {
  const a = by ?? enqueuerOf(db.sql, e);
  dropGroup(db, e, "dequeued", now);
  db.sql.exec("DELETE FROM queue_entries WHERE pull = ?", e.pull);
  invalidateFrom(db, e.base, e.seq, now);
  db.sql.exec("UPDATE reviews SET dirty = dirty + 1 WHERE id = ?", e.pull);
  timeline(
    db,
    a,
    e.pull,
    "removed_from_merge_queue",
    {
      reason,
      before_commit: e.head,
      ...(detail !== null ? { detail } : {}),
    },
    now,
  );
  const issue = mustIssue(db.sql, e.pull);
  record(db, a, issue, "pull_request", "dequeued", { reason }, now, {
    timeline: false,
  });
  const am =
    db.sql
      .exec<{ a: string | null }>(
        "SELECT auto_merge AS a FROM reviews WHERE id = ?",
        e.pull,
      )
      .toArray()[0]?.a ?? null;
  if (am !== null && !keepAuto) {
    db.sql.exec(
      "UPDATE reviews SET auto_merge = NULL, auto_merge_due = NULL WHERE id = ?",
      e.pull,
    );
    const why = `removed from the merge queue (${reason}${detail !== null ? `: ${detail}` : ""})`;
    record(
      db,
      a,
      issue,
      "pull_request",
      "auto_merge_disabled",
      { reason: why },
      now,
      { timeline: false },
    );
    timeline(db, a, e.pull, "auto_merge_disabled", { reason: why }, now);
  }
}

/** Delete an entry's group ref, if it has one, and say the group is gone. */
function dropGroup(
  db: PullDb,
  e: Entry,
  reason: "merged" | "invalidated" | "dequeued",
  now: number,
): void {
  if (e.group_ref === null || e.group_head === null) return;
  const a = enqueuerOf(db.sql, e);
  const at = db.cur(e.group_ref);
  if (at !== ZERO_ID)
    db.apply(a, { ref: e.group_ref, old: at, new: ZERO_ID }, "queue", now);
  db.emit(
    a,
    "merge_group",
    { action: "destroyed", reason, merge_group: mergeGroupJson(e) },
    now,
  );
}

/**
 * Every entry of `base` after `seq` (all of them with null) loses its group and waits to be
 * built again: its group was built on something that is no longer what will land ahead of it.
 */
function invalidateFrom(
  db: PullDb,
  base: string,
  seq: number | null,
  now: number,
): void {
  const rows = entriesOf(db.sql, base).filter(
    (e) => (seq === null || e.seq > seq) && e.state !== "queued",
  );
  for (const e of rows) {
    dropGroup(db, e, "invalidated", now);
    db.sql.exec(
      "UPDATE queue_entries SET state = 'queued', gen = gen + 1, attempts = 0, group_base = NULL, group_head = NULL, group_ref = NULL, group_commit = NULL, checks_at = NULL WHERE pull = ?",
      e.pull,
    );
  }
}

// ---- the driver ----

/**
 * Start what can start for `base`'s queue: land the first entry if its group passed, and build
 * the next group if one may be built. Each start marks its entry (locked, building) before its
 * event goes out, so calling this again is harmless. Only the DO's tables and its outbox: callable
 * from CI's transactions (sql only).
 */
export function schedule(sql: SqlStorage, base: string, now: number): void {
  const q = queueOf(sql, base);
  if (q === undefined) return;
  const rows = entriesOf(sql, base);
  const [first] = rows;
  if (first === undefined) return;
  // A failed entry leaves at its tick (it needs ref writes); nothing starts until then.
  if (rows.some((e) => e.state === "failed")) return;
  if (first.state === "mergeable") {
    sql.exec(
      "UPDATE queue_entries SET state = 'locked', step_at = ? WHERE pull = ?",
      now,
      first.pull,
    );
    emitStep(
      sql,
      first,
      { op: "land", number: first.pull, gen: first.gen, base },
      now,
    );
  }
  if (rows.some((e) => e.state === "building")) return;
  const built = rows.filter((e) => e.state !== "queued").length;
  if (built >= Math.max(1, q.config.maxBuild)) return;
  const i = rows.findIndex((e) => e.state === "queued");
  // (rows[-1] is undefined: none queued.)
  const e = rows[i];
  if (e === undefined) return;
  const prev = i > 0 ? rows[i - 1] : undefined;
  if (prev !== undefined && prev.group_head === null) return;
  // min_entries_to_merge: the first group waits for that many entries, or the wait to run out
  // (the Repo DO's alarm wakes it: nextDeadline).
  if (
    prev === undefined &&
    q.config.minMerge > 1 &&
    rows.length < q.config.minMerge &&
    first.enqueued_at + q.config.minWait * 60_000 > now
  )
    return;
  const onto = prev?.group_head ?? cur(sql, base);
  if (onto === ZERO_ID) return;
  sql.exec(
    "UPDATE queue_entries SET state = 'building', group_base = ?, step_at = ? WHERE pull = ?",
    onto,
    now,
    e.pull,
  );
  emitStep(sql, e, { op: "build", number: e.pull, gen: e.gen, base }, now);
}

/** The required checks at an entry's group head: success, failure, or pending. */
/** One required check on a group's head: its state, and where it ran (a check run, a status's target). */
export type GroupCheck = {
  name: string;
  /** reported: the rule wants githost's runner (app_id 15368) and only a report of it exists, which doesn't count. */
  state: "success" | "failure" | "pending" | "missing" | "reported";
  check_run_id: number | null;
  workflow: boolean;
  url: string | null;
  /** The source the rule wants: 15368 (githost's runner) or null (any). */
  app_id: number | null;
  /** Who reported it, for a `reported` check. */
  reported_by: string | null;
};

/** An entry as the queue's list shows it (Repo.mergeQueue): its pull request and its group's checks. */
export type ListedEntry = Entry & {
  position: number;
  pr: {
    title: string;
    author: string;
    authorKind: string;
    authorId: number | null;
    owner: string | null;
    ownerType?: "User" | "Bot" | "Organization" | null;
  } | null;
  checks: {
    state: "success" | "failure" | "pending";
    contexts: GroupCheck[];
  } | null;
};

/**
 * The group head's required checks, or null before the group is built: per context, the latest
 * check run (this attempt's, for a workflow's) and the latest status, as requiredChecksState
 * reads them, honoring each context's source (`runner`: githost's runner only). At most three
 * indexed reads per required context.
 */
export function groupChecks(
  sql: SqlStorage,
  e: Entry,
  contexts: string[],
  runner: ReadonlySet<string> = new Set(),
): ListedEntry["checks"] {
  const head = e.group_head;
  if (head === null) return null;
  ensureCi(sql);
  const out: GroupCheck[] = requiredChecksState(
    sql,
    head,
    contexts,
    runner,
  ).checks.map((x) => {
    const at =
      x.satisfied_by ?? latestOf(sql, head, x.context, runner.has(x.context));
    return {
      name: x.context,
      state: x.state,
      check_run_id: at?.type === "check_run" ? at.id : null,
      workflow: at !== undefined && at.run_id !== null,
      url: at?.url ?? null,
      app_id: x.app_id,
      reported_by: x.reported_by?.login ?? null,
    };
  });
  const state = out.some((x) => x.state === "failure")
    ? "failure"
    : out.every((x) => x.state === "success")
      ? "success"
      : "pending";
  return { state, contexts: out };
}

/** Where an unsatisfied context's newest answer is (for its link): a job's check run when the rule wants the runner, else the newest check run or status; undefined when there's none. */
function latestOf(
  sql: SqlStorage,
  sha: string,
  name: string,
  runnerOnly: boolean,
):
  | {
      type: "check_run" | "status";
      id: number;
      run_id: number | null;
      url: string | null;
    }
  | undefined {
  const c = sql
    .exec<{ id: number; run_id: number | null; details_url: string | null }>(
      `SELECT c.id, c.run_id, c.details_url FROM ci_checks c WHERE c.head_sha = ? AND c.name = ?
       AND (${runnerOnly ? "c.kind = 'job' AND" : "c.kind = 'check' OR"} c.attempt = (SELECT attempt FROM ci_runs WHERE id = c.run_id)) ORDER BY c.id DESC LIMIT 1`,
      sha,
      name,
    )
    .toArray()[0];
  if (c !== undefined)
    return {
      type: "check_run",
      id: c.id,
      run_id: c.run_id,
      url: c.run_id !== null ? null : c.details_url,
    };
  if (runnerOnly) return undefined;
  const st = sql
    .exec<{ id: number; target_url: string | null }>(
      "SELECT id, target_url FROM ci_statuses WHERE sha = ? AND context = ? ORDER BY id DESC LIMIT 1",
      sha,
      name,
    )
    .toArray()[0];
  return st === undefined
    ? undefined
    : { type: "status", id: st.id, run_id: null, url: st.target_url };
}

export function groupVerdict(
  sql: SqlStorage,
  e: Entry,
  contexts: string[],
  runner: ReadonlySet<string> = new Set(),
): "success" | "failure" | "pending" {
  if (e.group_head === null) return "pending";
  if (contexts.length === 0) return "success";
  const s = requiredChecksState(sql, e.group_head, contexts, runner);
  return s.failing.length > 0
    ? "failure"
    : s.state === "success"
      ? "success"
      : "pending";
}

/**
 * CI's hook (pulls/store.ts headChecksChanged, in CI's transaction): a check or status at `sha`
 * changed. A group whose head it is passes (mergeable, and maybe lands) or fails (it leaves at
 * a tick, which the consumer runs). At most a few rows; never throws.
 */
export function queueChecksChanged(
  sql: SqlStorage,
  sha: string,
  now: number,
): void {
  try {
    const rows = sql
      .exec<Entry>(
        // Every entry the group's head carries (one base's queue: local rows).
        `SELECT ${COLS} FROM queue_entries WHERE group_head = ? AND state = 'awaiting_checks'`,
        sha,
      )
      .toArray();
    for (const e of rows) settleChecks(sql, e, now);
  } catch (err) {
    if (!/no such table/.test((err as Error).message))
      console.error(`queue: checks at ${sha}: ${(err as Error).message}`);
  }
}

function settleChecks(sql: SqlStorage, e: Entry, now: number): void {
  const q = queueOf(sql, e.base);
  if (q === undefined) return;
  const v = groupVerdict(sql, e, q.contexts, q.runner);
  if (v === "success") {
    sql.exec(
      "UPDATE queue_entries SET state = 'mergeable' WHERE pull = ? AND gen = ?",
      e.pull,
      e.gen,
    );
    schedule(sql, e.base, now);
  } else if (v === "failure") {
    sql.exec(
      "UPDATE queue_entries SET state = 'failed' WHERE pull = ? AND gen = ?",
      e.pull,
      e.gen,
    );
    emitStep(sql, e, { op: "tick", base: e.base }, now);
  }
}

/**
 * The Repo DO's bookkeeping for `base` (a tick, the alarm): failed entries leave, entries whose
 * checks ran out of time leave, a queue its rule no longer has is cleared; then schedule.
 */
export function tick(db: PullDb, base: string, now: number): void {
  const q = queueOf(db.sql, base);
  for (let k = 0; k < MAX_ENTRIES; k++) {
    const rows = entriesOf(db.sql, base);
    const e =
      q === undefined
        ? rows[0]
        : rows.find(
            (x) =>
              x.state === "failed" ||
              (x.state === "awaiting_checks" &&
                x.checks_at !== null &&
                x.checks_at + q.config.timeout * 60_000 <= now),
          );
    if (e === undefined) break;
    if (q === undefined)
      remove(
        db,
        null,
        e,
        "QUEUE_CLEARED",
        now,
        `${branch(base)} no longer has a merge queue`,
      );
    else if (e.state === "failed")
      remove(
        db,
        null,
        e,
        "CI_FAILURE",
        now,
        failingDetail(db.sql, e, q.contexts, q.runner),
      );
    else
      remove(
        db,
        null,
        e,
        "CI_TIMEOUT",
        now,
        `required checks didn't finish within ${q.config.timeout} minutes`,
      );
  }
  // A step not heard back from (its event lost, or dead-lettered after its retries): send it again.
  if (q !== undefined)
    for (const e of entriesOf(db.sql, base))
      if (
        (e.state === "building" || e.state === "locked") &&
        e.step_at !== null &&
        e.step_at + STEP_STALL_MS <= now
      ) {
        db.sql.exec(
          "UPDATE queue_entries SET step_at = ? WHERE pull = ?",
          now,
          e.pull,
        );
        emitStep(
          db.sql,
          e,
          {
            op: e.state === "building" ? "build" : "land",
            number: e.pull,
            gen: e.gen,
            base,
          },
          now,
        );
      }
  schedule(db.sql, base, now);
}

function failingDetail(
  sql: SqlStorage,
  e: Entry,
  contexts: string[],
  runner: ReadonlySet<string>,
): string | null {
  if (e.group_head === null || contexts.length === 0) return null;
  const f = requiredChecksState(sql, e.group_head, contexts, runner).failing;
  return f.length > 0
    ? `required checks failed at ${e.group_head.slice(0, 8)}: ${f.join(", ")}`
    : null;
}

/**
 * Every base with entries: the alarm and rule changes visit each, so every queue's check timeouts
 * fire. Bases are branches whose rules require a merge queue, and each visit is local SQL.
 */
export function queuedBases(sql: SqlStorage): string[] {
  try {
    return sql
      .exec<{ base: string }>("SELECT DISTINCT base FROM queue_entries")
      .toArray()
      .map((r) => r.base);
  } catch {
    return [];
  }
}

/** When the alarm should next look at the queues (check timeouts, min-entries waits), or null. */
export function nextDeadline(sql: SqlStorage): number | null {
  let next: number | null = null;
  for (const base of queuedBases(sql)) {
    const q = queueOf(sql, base);
    if (q === undefined) return Date.now();
    const rows = entriesOf(sql, base);
    for (const e of rows) {
      if (e.state === "awaiting_checks" && e.checks_at !== null)
        next = Math.min(
          next ?? Infinity,
          e.checks_at + q.config.timeout * 60_000,
        );
      if (
        (e.state === "building" || e.state === "locked") &&
        e.step_at !== null
      )
        next = Math.min(next ?? Infinity, e.step_at + STEP_STALL_MS);
    }
    const head = rows[0];
    if (
      q.config.minMerge > 1 &&
      head !== undefined &&
      rows.every((e) => e.state === "queued")
    )
      next = Math.min(
        next ?? Infinity,
        head.enqueued_at + q.config.minWait * 60_000,
      );
  }
  return next;
}

// ---- building a group (pulls/consumer.ts, op build) ----

export interface BuildJob {
  number: number;
  gen: number;
  ours: string;
  theirs: string;
  method: "merge" | "squash" | "rebase";
  message: string;
  author: string;
  /** The author's account id (reviews.author_id; null: not known), for its commit email. */
  authorId: number | null;
  enqueuer: Actor;
  /** The base the group lands on (push hooks judge its move: pulls/consumer.ts). */
  base: string;
}

/** What the engine needs to build entry `n`'s group at generation `gen`, or undefined when stale. */
export function buildJob(
  sql: SqlStorage,
  n: number,
  gen: number,
): BuildJob | undefined {
  const e = entryOf(sql, n);
  if (
    e === undefined ||
    e.gen !== gen ||
    e.state !== "building" ||
    e.group_base === null
  )
    return undefined;
  const q = queueOf(sql, e.base);
  if (q === undefined) return undefined;
  const p = sql
    .exec<{
      title: string;
      author: string;
      author_id: number | null;
      head_ref: string | null;
    }>(
      "SELECT i.title, r.author, r.author_id, r.head_ref FROM reviews r JOIN issues i ON i.number = r.id WHERE r.id = ?",
      n,
    )
    .toArray()[0];
  if (p === undefined) return undefined;
  const method = q.config.method.toLowerCase() as BuildJob["method"];
  const from = p.head_ref !== null ? branch(p.head_ref) : `pull/${n}/head`;
  const message =
    method === "squash"
      ? `${p.title} (#${n})\n`
      : `Merge pull request #${n} from ${from}\n\n${p.title}\n\nMerged by the merge queue into ${branch(e.base)}, for ${e.enqueuer}.\n`;
  return {
    number: n,
    gen,
    ours: e.group_base,
    theirs: e.head,
    method,
    message,
    author: p.author,
    authorId: p.author_id,
    enqueuer: enqueuerOf(sql, e),
    base: e.base,
  };
}

/** The engine's commit description (engine api.rs commit_json). */
export type EngineCommit = {
  oid: string;
  tree: string;
  message: string;
  author: { name: string; email: string; at: number };
  committer: { name: string; email: string; at: number };
};

/** The engine's commit description as GitHub's head_commit (null: the engine described none). */
export function headCommit(c: EngineCommit | null, oid: string) {
  if (c === null) return { id: oid };
  return {
    id: c.oid,
    tree_id: c.tree,
    message: c.message,
    timestamp: new Date(c.committer.at).toISOString(),
    author: { name: c.author.name, email: c.author.email },
    committer: { name: c.committer.name, email: c.committer.email },
  };
}

export type BuildResult =
  | {
      ok: true;
      oid: string;
      commit: ReturnType<typeof headCommit>;
      /** The commits the build made: the group head, and a rebase's replayed commits. */
      made: string[];
    }
  | { ok: false; conflicts: string[] }
  | { ok: false; error: string }
  /** A push hook refused the group (pushhooks/): git's lines. */
  | { ok: false; refused: string };

/**
 * The engine built (or couldn't build) entry `n`'s group. Stale (another generation, or not
 * building any more, as when a retried job reports twice): nothing. Built: the group's ref is
 * created from zero, checks are requested, and the checks already there are read. A conflict
 * removes the entry; an engine error leaves it building for the retry, until BUILD_ATTEMPTS.
 * Returns what happened, so the consumer knows whether to retry.
 */
export function built(
  db: PullDb,
  n: number,
  gen: number,
  r: BuildResult,
  now: number,
): "built" | "stale" | "removed" | "retry" {
  const e = entryOf(db.sql, n);
  if (
    e === undefined ||
    e.gen !== gen ||
    e.state !== "building" ||
    e.group_base === null
  )
    return "stale";
  if (!r.ok && "conflicts" in r) {
    remove(
      db,
      null,
      e,
      "MERGE_CONFLICT",
      now,
      r.conflicts.length > 0
        ? `conflicts with the pull requests ahead of it: ${r.conflicts.slice(0, 5).join(", ")}`
        : null,
    );
    schedule(db.sql, e.base, now);
    return "removed";
  }
  // A push hook refused the group's move of the base: a rule of the repository, so GitHub's
  // BRANCH_PROTECTIONS, with the hook's lines as the entry's detail.
  if (!r.ok && "refused" in r) {
    remove(db, null, e, "BRANCH_PROTECTIONS", now, r.refused);
    schedule(db.sql, e.base, now);
    return "removed";
  }
  if (!r.ok) {
    if (e.attempts + 1 >= BUILD_ATTEMPTS) {
      remove(
        db,
        null,
        e,
        "UNKNOWN_REMOVAL_REASON",
        now,
        `the engine failed to build the group: ${r.error}`,
      );
      schedule(db.sql, e.base, now);
      return "removed";
    }
    db.sql.exec(
      "UPDATE queue_entries SET attempts = attempts + 1 WHERE pull = ?",
      n,
    );
    return "retry";
  }
  const ref = groupRef(e.base, n, e.head);
  const a = enqueuerOf(db.sql, e);
  // From zero: a ref left behind (a restore, a crash between steps) is replaced, never doubled.
  const at = db.cur(ref);
  if (at !== r.oid) db.apply(a, { ref, old: at, new: r.oid }, "queue", now);
  db.sql.exec(
    "UPDATE queue_entries SET state = 'awaiting_checks', group_head = ?, group_ref = ?, group_commit = ?, checks_at = ? WHERE pull = ?",
    r.oid,
    ref,
    JSON.stringify(r.commit),
    now,
    n,
  );
  const fresh: Entry = {
    ...e,
    state: "awaiting_checks",
    group_head: r.oid,
    group_ref: ref,
    group_commit: JSON.stringify(r.commit),
    checks_at: now,
  };
  db.emit(
    a,
    "merge_group",
    { action: "checks_requested", merge_group: mergeGroupJson(fresh) },
    now,
  );
  // Checks may already be there (a group rebuilt to the same commit), or none are required.
  settleChecks(db.sql, fresh, now);
  schedule(db.sql, e.base, now);
  return "built";
}

// ---- landing (pulls/consumer.ts, op land) ----

export interface LandJob {
  number: number;
  gen: number;
  base: string;
  enqueuer: Actor;
}

/** Whose authorization landing entry `n` at generation `gen` needs, or undefined when stale. */
export function landJob(
  sql: SqlStorage,
  n: number,
  gen: number,
): LandJob | undefined {
  const e = entryOf(sql, n);
  if (e === undefined || e.gen !== gen || e.state !== "locked")
    return undefined;
  return { number: n, gen, base: e.base, enqueuer: enqueuerOf(sql, e) };
}

/**
 * Land entry `n`: fast-forward its base from the group's base to its head (compare-and-swap),
 * merged by the enqueuer, through mergePull, so the pull request closes as any merge does.
 * `mayMerge`: the enqueuer may still merge into the base (authorizeAs, in the consumer), or why
 * not when their path grants don't cover the pull request's changes.
 * `merge`: pulls/store.ts mergePull (passed in: store.ts imports this module).
 */
export function land(
  db: PullDb,
  n: number,
  gen: number,
  mayMerge: boolean | string,
  now: number,
  merge: (
    db: PullDb,
    a: Actor,
    n: number,
    m: {
      head: string;
      old: string;
      merged: string;
      method: MergeMethod;
      requireApproval: boolean;
      intoDefault: boolean;
    },
    now: number,
  ) => { error: string | null },
  intoDefault: boolean,
  /** The enqueuer's teams in the owner org now (ids): bypass teams. */
  teams: readonly string[] = [],
): "merged" | "stale" | "removed" | "rebuilt" {
  const e = entryOf(db.sql, n);
  if (
    e === undefined ||
    e.gen !== gen ||
    e.state !== "locked" ||
    e.group_head === null ||
    e.group_base === null
  )
    return "stale";
  const q = queueOf(db.sql, e.base);
  if (q === undefined) {
    tick(db, e.base, now);
    return "removed";
  }
  const fail = (reason: RemovalReason, detail: string) => {
    remove(db, null, e, reason, now, detail);
    schedule(db.sql, e.base, now);
    return "removed" as const;
  };
  if (mayMerge === false)
    return fail(
      "BRANCH_PROTECTIONS",
      `${e.enqueuer}, who added it, can no longer merge into ${branch(e.base)}`,
    );
  if (typeof mayMerge === "string")
    return fail(
      "BRANCH_PROTECTIONS",
      `${e.enqueuer}, who added it: ${mayMerge}`,
    );
  const p = db.sql
    .exec<{ head: string; state: string }>(
      "SELECT head, state FROM reviews WHERE id = ?",
      n,
    )
    .toArray()[0];
  if (p === undefined || p.state === "merged")
    return fail("ALREADY_MERGED", "the pull request was already merged");
  if (p.head !== e.head)
    return fail("UNKNOWN_REMOVAL_REASON", "its head changed");
  // The base moved under the queue (a bypass push): every group is rebuilt on the new tip.
  if (db.cur(e.base) !== e.group_base) {
    invalidateFrom(db, e.base, null, now);
    schedule(db.sql, e.base, now);
    return "rebuilt";
  }
  // The rest of the rule, for the enqueuer, at landing: the group's checks stand in for the
  // head's, and the group was built, so strict, conflicts and the queue's own blocker don't apply.
  const g = gate(
    db.sql,
    n,
    { name: e.enqueuer, admin: e.admin === 1, teams },
    e.group_base,
  );
  const left = (g?.blockers ?? []).filter(
    (b) =>
      ![
        "merge_queue",
        "strict",
        "required_status_checks",
        "required_check_source",
        "conflict",
      ].includes(b.rule),
  );
  if (left.length > 0)
    return fail("BRANCH_PROTECTIONS", left.map((b) => b.hint).join("; "));
  // Out of the queue first: the base's move then finds the next entry built on it (baseMoved).
  db.sql.exec("DELETE FROM queue_entries WHERE pull = ?", n);
  const a = enqueuerOf(db.sql, e);
  const out = merge(
    db,
    a,
    n,
    {
      head: e.head,
      old: e.group_base,
      merged: e.group_head,
      method: q.config.method.toLowerCase() as MergeMethod,
      requireApproval: false,
      intoDefault,
    },
    now,
  );
  if (out.error !== null)
    throw new Error(
      `queue: merging #${n} failed after its checks: ${out.error}`,
    );
  dropGroup(db, e, "merged", now);
  schedule(db.sql, e.base, now);
  return "merged";
}

// ---- other writes that touch the queue ----

/**
 * A ref moved (repo.ts apply, inside its transaction). If it is a base with built groups and the
 * first of them wasn't built on the new tip, the base moved outside the queue (a bypass push,
 * an admin's merge): every group is rebuilt on it. A deleted base clears its queue.
 */
export function baseMoved(
  db: PullDb,
  ref: string,
  tip: string,
  now: number,
): void {
  if (ref.startsWith(QUEUE_PREFIX) || !ref.startsWith("refs/heads/")) return;
  let any: boolean;
  try {
    any =
      db.sql
        .exec("SELECT 1 FROM queue_entries WHERE base = ? LIMIT 1", ref)
        .toArray().length > 0;
  } catch {
    return;
  }
  if (!any) return;
  if (tip === ZERO_ID) {
    for (const e of entriesOf(db.sql, ref))
      remove(db, null, e, "QUEUE_CLEARED", now, `${branch(ref)} was deleted`);
    return;
  }
  const firstBuilt = entriesOf(db.sql, ref).find((e) => e.state !== "queued");
  if (firstBuilt !== undefined && firstBuilt.group_base !== tip)
    invalidateFrom(db, ref, null, now);
  schedule(db.sql, ref, now);
}

/** After a restore (repo/export.ts): no step in flight survives it, so every group is rebuilt. */
export function restored(db: PullDb, now: number): void {
  for (const base of queuedBases(db.sql)) {
    invalidateFrom(db, base, null, now);
    db.sql.exec(
      "UPDATE queue_entries SET state = 'queued', gen = gen + 1 WHERE base = ?",
      base,
    );
    schedule(db.sql, base, now);
  }
}

/**
 * Auto-merge on a queue base (pulls/automerge.ts autoMergeDue): once nothing but the queue
 * blocks the enabler, queue one `enqueue` step (at most once per head and tip: `due`). Sql only.
 */
export function enqueueDue(
  sql: SqlStorage,
  n: number,
  am: {
    by: string;
    byKind: string;
    id: number | null;
    admin: boolean;
    teams?: string[] | undefined;
  },
  head: string,
  base: string,
  token: string,
  now: number,
): boolean {
  if (entryOf(sql, n) !== undefined) return false;
  const b = enqueueBlockers(
    sql,
    n,
    { name: am.by, admin: am.admin, teams: am.teams ?? [] },
    base,
  );
  if (b === undefined || b.length > 0) return false;
  sql.exec("UPDATE reviews SET auto_merge_due = ? WHERE id = ?", token, n);
  emitStep(
    sql,
    { enqueuer: am.by, enqueuer_kind: am.byKind, enqueuer_id: am.id },
    { op: "enqueue", number: n, head },
    now,
  );
  return true;
}

// ---- reading ----

/** GitHub's MergeQueueEntryState for an entry. */
export function entryState(
  s: EntryState,
): "QUEUED" | "AWAITING_CHECKS" | "MERGEABLE" | "UNMERGEABLE" | "LOCKED" {
  return s === "queued" || s === "building"
    ? "QUEUED"
    : s === "awaiting_checks"
      ? "AWAITING_CHECKS"
      : s === "mergeable"
        ? "MERGEABLE"
        : s === "failed"
          ? "UNMERGEABLE"
          : "LOCKED";
}

/** Pull request `n`'s entry with its position (1-based) in its base's queue, or undefined when it isn't queued. */
export function entryWithPosition(
  sql: SqlStorage,
  n: number,
): (Entry & { position: number }) | undefined {
  const e = entryOf(sql, n);
  return e === undefined ? undefined : positioned(sql, e);
}

/** An entry with its position (1-based) in its base's queue. */
function positioned(sql: SqlStorage, e: Entry): Entry & { position: number } {
  const ahead = sql
    .exec<{ c: number }>(
      "SELECT COUNT(*) AS c FROM queue_entries WHERE base = ? AND seq < ?",
      e.base,
      e.seq,
    )
    .one().c;
  return { ...e, position: ahead + 1 };
}
