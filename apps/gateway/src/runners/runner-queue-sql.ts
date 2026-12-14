// A runner's queue, DO SQL (runners/runner-queue.ts): the runner, its jobs, its view of the
// sessions on it, and the folders it last reported. Every function here is local storage: no
// subrequests, and each reads at most a bounded number of rows (the caps in runners.ts).
import type { SqlStorage, SqlStorageValue } from "@cloudflare/workers-types";
import type { Migration } from "../migrate";
import queue0001 from "../../migrations/runner-queue/0001-queue.sql";
import queue0002 from "../../migrations/runner-queue/0002-outbox.sql";
import queue0003 from "../../migrations/runner-queue/0003-kept.sql";
import queue0004 from "../../migrations/runner-queue/0004-pruned.sql";
import {
  type Job,
  type JobKind,
  type JobResult,
  type JobSpec,
  KEEP_DONE,
  type KeptWork,
  LEASE_MS,
  MAX_TRIES,
  type QueueSession,
  type Report,
  type ReportAnswer,
  type RunnerKind,
  type SessionState,
} from "./runners";

export const migrations: readonly Migration[] = [
  { aspect: "runner-queue", version: 1, name: "queue", sql: queue0001 },
  { aspect: "runner-queue", version: 2, name: "outbox", sql: queue0002 },
  { aspect: "runner-queue", version: 3, name: "kept", sql: queue0003 },
  { aspect: "runner-queue", version: 4, name: "pruned", sql: queue0004 },
];

type R<T> = T & Record<string, SqlStorageValue>;

/** Most jobs waiting at once on one runner; past it, enqueue refuses. */
export const MAX_OPEN_JOBS = 1_000;
/** Most sessions not ended on one runner (live ones, and those starting or stopping). */
export const MAX_LIVE_SESSIONS = 200;
/** How long an ended session stays in the queue's view (the agent's Account DO keeps the record). */
export const ENDED_KEEP_MS = 30 * 86_400_000;

/** Jobs that take a place among the runner's running sessions: they wait while it's full. */
const NEEDS_ROOM: readonly JobKind[] = ["start", "wake", "resume"];

export interface RunnerInfo {
  readonly id: string;
  readonly owner: string;
  readonly ownerId: number;
  readonly ownerType: "User" | "Organization";
  readonly name: string;
  readonly kind: RunnerKind;
  readonly capacity: number;
  readonly createdAt: number;
  readonly revokedAt: number | null;
  readonly seenAt: number | null;
  readonly diskFree: number | null;
}

type RunnerDb = {
  id: string;
  owner: string;
  owner_id: number;
  owner_type: string;
  name: string;
  kind: string;
  capacity: number;
  created_at: number;
  revoked_at: number | null;
  seen_at: number | null;
  disk_free: number | null;
};

export function runner(sql: SqlStorage): RunnerInfo | undefined {
  const r = sql.exec<RunnerDb>("SELECT * FROM runner").toArray()[0];
  return r === undefined
    ? undefined
    : {
        id: r.id,
        owner: r.owner,
        ownerId: r.owner_id,
        ownerType: r.owner_type === "Organization" ? "Organization" : "User",
        name: r.name,
        kind: r.kind as RunnerKind,
        capacity: r.capacity,
        createdAt: r.created_at,
        revokedAt: r.revoked_at,
        seenAt: r.seen_at,
        diskFree: r.disk_free,
      };
}

/** Set the runner up; false if this queue already holds one. */
export function initRunner(
  sql: SqlStorage,
  r: Omit<RunnerInfo, "revokedAt" | "seenAt" | "diskFree">,
): boolean {
  return (
    sql.exec(
      "INSERT INTO runner (k, id, owner, owner_id, owner_type, name, kind, capacity, created_at) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (k) DO NOTHING",
      r.id,
      r.owner,
      r.ownerId,
      r.ownerType,
      r.name,
      r.kind,
      r.capacity,
      r.createdAt,
    ).rowsWritten > 0
  );
}

export function revokeRunner(sql: SqlStorage, now: number): void {
  sql.exec("UPDATE runner SET revoked_at = ? WHERE revoked_at IS NULL", now);
}

export function setCapacity(sql: SqlStorage, capacity: number): void {
  sql.exec("UPDATE runner SET capacity = ?", capacity);
}

// ---- sessions ----

type SessionDb = {
  id: string;
  agent: string;
  state: string;
  native_id: string | null;
  since: number;
  why: string | null;
};

const sessionOf = (r: SessionDb): QueueSession => ({
  id: r.id,
  agent: r.agent,
  state: r.state as SessionState,
  nativeId: r.native_id,
  since: r.since,
  why: r.why,
});

export function session(sql: SqlStorage, id: string): QueueSession | undefined {
  const r = sql
    .exec<SessionDb>("SELECT * FROM sessions WHERE id = ?", id)
    .toArray()[0];
  return r === undefined ? undefined : sessionOf(r);
}

/** The sessions not ended, oldest first (at most MAX_LIVE_SESSIONS). */
export function liveSessions(sql: SqlStorage): QueueSession[] {
  return sql
    .exec<SessionDb>(
      "SELECT * FROM sessions WHERE state != 'ended' ORDER BY since LIMIT ?",
      MAX_LIVE_SESSIONS,
    )
    .toArray()
    .map(sessionOf);
}

/**
 * Places taken: sessions running, and starts the runner has taken but not answered. A start still
 * queued takes none; it's what waits for a place.
 */
function busy(sql: SqlStorage): number {
  return (
    sql
      .exec<{ n: number }>(
        "SELECT (SELECT count(*) FROM sessions WHERE state = 'running') + (SELECT count(*) FROM jobs WHERE state = 'leased' AND kind IN ('start', 'resume')) AS n",
      )
      .toArray()[0]?.n ?? 0
  );
}

/** A session moves to `state` (with why it ended); the change, or undefined if it was already so. */
export function moveSession(
  sql: SqlStorage,
  id: string,
  state: SessionState,
  now: number,
  o: {
    nativeId?: string | undefined;
    workdir?: string | undefined;
    why?: string | undefined;
    /** A move githost asked for (a stop, a renew): the agent's record has it already. */
    quiet?: boolean;
    /** Ending: what the runner kept of its work. */
    kept?: readonly KeptWork[] | undefined;
  } = {},
): QueueSession | undefined {
  const before = session(sql, id);
  if (before === undefined) return undefined;
  // Ended is final, and stopping goes only to ended: a start answered after its stop was queued
  // keeps the session stopping (its native id noted), for the stop to end.
  if (before.state === "ended") return undefined;
  if (before.state === "stopping" && state !== "ended") {
    if (o.nativeId !== undefined) {
      sql.exec(
        "UPDATE sessions SET native_id = ? WHERE id = ?",
        o.nativeId,
        id,
      );
      if (o.quiet !== true)
        tell(sql, { ...before, nativeId: o.nativeId }, o.workdir);
    }
    return undefined;
  }
  if (before.state === state && o.nativeId === undefined) return undefined;
  sql.exec(
    "UPDATE sessions SET state = ?, since = CASE WHEN state = ? THEN since ELSE ? END, native_id = coalesce(?, native_id), why = ? WHERE id = ?",
    state,
    state,
    now,
    o.nativeId ?? null,
    // Ended: why. Running from a resume: whether it resumed ("resumed", or "fresh: <why>").
    state === "ended" || state === "running" ? (o.why ?? null) : null,
    id,
  );
  const after = session(sql, id)!;
  if (o.quiet !== true) tell(sql, after, o.workdir, o.kept);
  return after;
}

// ---- the outbox: moves on their way to each agent's Account DO ----

export interface Told {
  readonly seq: number;
  readonly session: string;
  readonly agent: string;
  readonly state: SessionState;
  readonly why: string | null;
  readonly nativeId: string | null;
  readonly workdir: string | null;
  readonly kept: readonly KeptWork[] | null;
}

function tell(
  sql: SqlStorage,
  s: QueueSession,
  workdir: string | undefined,
  kept?: readonly KeptWork[],
): void {
  sql.exec(
    "INSERT INTO outbox (session, agent, state, since, why, native_id, workdir, kept) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    s.id,
    s.agent,
    s.state,
    s.since,
    s.why,
    s.nativeId,
    workdir ?? null,
    kept !== undefined && kept.length > 0 ? JSON.stringify(kept) : null,
  );
}

/** The oldest moves not yet told, at most `n`. */
export function untold(sql: SqlStorage, n: number): Told[] {
  return sql
    .exec<{
      seq: number;
      session: string;
      agent: string;
      state: string;
      why: string | null;
      native_id: string | null;
      workdir: string | null;
      kept: string | null;
    }>("SELECT * FROM outbox ORDER BY seq LIMIT ?", n)
    .toArray()
    .map((r) => ({
      seq: r.seq,
      session: r.session,
      agent: r.agent,
      state: r.state as SessionState,
      why: r.why,
      nativeId: r.native_id,
      workdir: r.workdir,
      kept: r.kept !== null ? (JSON.parse(r.kept) as KeptWork[]) : null,
    }));
}

export function told(sql: SqlStorage, seq: number): void {
  sql.exec("DELETE FROM outbox WHERE seq = ?", seq);
}

// ---- jobs ----

type JobDb = {
  seq: number;
  id: string;
  kind: string;
  agent: string;
  session: string;
  spec: string;
  state: string;
  lease_until: number | null;
  tries: number;
  created_at: number;
  done_at: number | null;
  result: string | null;
};

export interface StoredJob {
  readonly id: string;
  readonly kind: JobKind;
  readonly agent: string;
  readonly session: string;
  readonly state: "queued" | "leased" | "done";
  readonly tries: number;
  readonly createdAt: number;
  readonly doneAt: number | null;
  readonly result: JobResult | null;
  readonly spec: JobSpec;
}

const storedJob = (r: JobDb): StoredJob => ({
  id: r.id,
  kind: r.kind as JobKind,
  agent: r.agent,
  session: r.session,
  state: r.state as StoredJob["state"],
  tries: r.tries,
  createdAt: r.created_at,
  doneAt: r.done_at,
  result: r.result !== null ? (JSON.parse(r.result) as JobResult) : null,
  spec: JSON.parse(r.spec) as JobSpec,
});

export function job(sql: SqlStorage, id: string): StoredJob | undefined {
  const r = sql.exec<JobDb>("SELECT * FROM jobs WHERE id = ?", id).toArray()[0];
  return r === undefined ? undefined : storedJob(r);
}

/**
 * The newest finish among the done jobs retention has let go (KEEP_DONE), or undefined when none
 * has gone: a job done at or before it may be missing from the runner's page.
 */
export function jobsPrunedBefore(sql: SqlStorage): number | undefined {
  return sql
    .exec<{ before: number }>("SELECT before FROM jobs_pruned")
    .toArray()[0]?.before;
}

/** The newest jobs, open and done (at most `limit`, ≤ 100). */
export function recentJobs(sql: SqlStorage, limit: number): StoredJob[] {
  return sql
    .exec<JobDb>(
      "SELECT * FROM jobs ORDER BY seq DESC LIMIT ?",
      Math.max(1, Math.min(limit, 100)),
    )
    .toArray()
    .map(storedJob);
}

export type EnqueueRefusal =
  | "revoked"
  | "wrong-owner"
  | "full"
  | "busy"
  | "no-session"
  | "session-exists"
  | "ended";

/**
 * Queue a job, and move the sessions it's about: a start opens its session (starting), a stop or
 * retire has its session stopping, a fresh both. The job's id, or why not.
 */
export function enqueue(
  sql: SqlStorage,
  spec: JobSpec,
  now: number,
  /** The agent's owner (person or org): a runner runs only its own owner's agents. */
  agentOwner: string,
): { id: string } | { refused: EnqueueRefusal } {
  const r = runner(sql);
  if (r === undefined || r.revokedAt !== null) return { refused: "revoked" };
  if (r.owner.toLowerCase() !== agentOwner.toLowerCase())
    return { refused: "wrong-owner" };
  const open =
    sql
      .exec<{ n: number }>(
        "SELECT count(*) AS n FROM jobs WHERE state != 'done'",
      )
      .toArray()[0]?.n ?? 0;
  if (open >= MAX_OPEN_JOBS) return { refused: "full" };
  const agent = spec.agent.login.toLowerCase();
  const opens =
    spec.kind === "start" || spec.kind === "fresh" || spec.kind === "resume";
  const starts = spec.kind === "start" || spec.kind === "resume";
  if (opens) {
    if (session(sql, spec.session) !== undefined)
      return { refused: "session-exists" };
    const live = liveSessions(sql);
    // One live session per agent (its Account DO holds the same rule for the agent as a whole).
    const mine = live.find((s) => s.agent === agent);
    if (starts && mine !== undefined) return { refused: "busy" };
    if (spec.kind === "fresh" && (mine === undefined || mine.id !== spec.ends))
      return { refused: "no-session" };
    if (starts && live.length >= MAX_LIVE_SESSIONS) return { refused: "full" };
  } else {
    // A retire for a session this queue has forgotten (ended past ENDED_KEEP_MS) still deletes the
    // agent's folder: the session is noted again, ended, for the job to name.
    if (spec.kind === "retire" && session(sql, spec.session) === undefined)
      sql.exec(
        "INSERT INTO sessions (id, agent, state, since, why) VALUES (?, ?, 'ended', ?, 'forgotten')",
        spec.session,
        agent,
        now,
      );
    const s = session(sql, spec.session);
    if (s === undefined || s.agent !== agent) return { refused: "no-session" };
    // A retire also deletes an ended session's folder.
    if (s.state === "ended" && spec.kind !== "retire")
      return { refused: "ended" };
    // A wake already waiting is the wake: many deliveries wake a session once.
    if (spec.kind === "wake") {
      const waiting = sql
        .exec<{ id: string }>(
          "SELECT id FROM jobs WHERE session = ? AND kind = 'wake' AND state != 'done' LIMIT 1",
          spec.session,
        )
        .toArray()[0];
      if (waiting !== undefined) return { id: waiting.id };
    }
  }
  const id = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
  sql.exec(
    "INSERT INTO jobs (id, kind, agent, session, spec, state, created_at) VALUES (?, ?, ?, ?, ?, 'queued', ?)",
    id,
    spec.kind,
    agent,
    spec.session,
    JSON.stringify(spec),
    now,
  );
  if (opens)
    sql.exec(
      "INSERT INTO sessions (id, agent, state, since) VALUES (?, ?, 'starting', ?)",
      spec.session,
      agent,
      now,
    );
  if (spec.kind === "fresh" && spec.ends !== undefined)
    moveSession(sql, spec.ends, "stopping", now, { quiet: true });
  if (spec.kind === "stop" || spec.kind === "retire")
    moveSession(sql, spec.session, "stopping", now, { quiet: true });
  return { id };
}

/**
 * The next job the runner may take now, leased to it until `now + LEASE_MS`, or null. Jobs go in
 * order, one at a time per agent (a stop never overtakes its agent's start); a start or wake
 * waits while the runner's running sessions fill its capacity, without holding up other jobs.
 * A lease that lapsed is offered again; one that lapsed MAX_TRIES times fails, as the runner's
 * answer would.
 */
export function takeJob(sql: SqlStorage, now: number): Job | null {
  const r = runner(sql);
  if (r === undefined || r.revokedAt !== null) return null;
  failLapsed(sql, now);
  const room = r.capacity - busy(sql);
  const next = sql
    .exec<JobDb>(
      `SELECT * FROM jobs j
        WHERE j.state != 'done' AND (j.state = 'queued' OR j.lease_until <= ?)
          AND NOT EXISTS (SELECT 1 FROM jobs e WHERE e.agent = j.agent AND e.state != 'done' AND e.seq < j.seq)
          AND (j.kind NOT IN (${NEEDS_ROOM.map(() => "?").join(", ")}) OR ? > 0)
        ORDER BY j.seq LIMIT 1`,
      now,
      ...NEEDS_ROOM,
      room,
    )
    .toArray()[0];
  if (next === undefined) return null;
  const leaseUntil = now + LEASE_MS;
  sql.exec(
    "UPDATE jobs SET state = 'leased', lease_until = ?, tries = tries + 1 WHERE seq = ?",
    leaseUntil,
    next.seq,
  );
  // A wake takes its place now: the runner is starting it.
  if (next.kind === "wake") {
    const s = session(sql, next.session);
    if (s?.state === "asleep") moveSession(sql, next.session, "running", now);
  }
  const spec = JSON.parse(next.spec) as JobSpec;
  return { ...spec, id: next.id, lease_until: leaseUntil };
}

/** Leases that lapsed for the last time: those jobs fail. */
function failLapsed(sql: SqlStorage, now: number): void {
  const dead = sql
    .exec<JobDb>(
      "SELECT * FROM jobs WHERE state = 'leased' AND lease_until <= ? AND tries >= ? LIMIT 20",
      now,
      MAX_TRIES,
    )
    .toArray();
  for (const d of dead)
    finish(
      sql,
      storedJob(d),
      { ok: false, error: `not acknowledged after ${MAX_TRIES} leases` },
      now,
    );
}

/** When the soonest lease lapses, or null: a waiting take looks again then. */
export function nextLapse(sql: SqlStorage, now: number): number | null {
  return (
    sql
      .exec<{ t: number | null }>(
        "SELECT min(lease_until) AS t FROM jobs WHERE state = 'leased' AND lease_until > ?",
        now,
      )
      .toArray()[0]?.t ?? null
  );
}

/** What a job's answer does to its sessions. */
function finish(
  sql: SqlStorage,
  j: StoredJob,
  result: JobResult,
  now: number,
): QueueSession[] {
  sql.exec(
    "UPDATE jobs SET state = 'done', done_at = ?, result = ?, lease_until = NULL WHERE id = ?",
    now,
    JSON.stringify(result),
    j.id,
  );
  const moved: (QueueSession | undefined)[] = [];
  const opts = { nativeId: result.native_id, workdir: result.workdir };
  switch (j.kind) {
    case "resume":
      // Running either way: resumed, or fresh in its folder; the agent's record hears which.
      moved.push(
        result.ok
          ? moveSession(sql, j.session, "running", now, {
              ...opts,
              why:
                result.resumed === true
                  ? "resumed"
                  : `fresh: ${result.why ?? "the runner started it fresh"}`,
            })
          : moveSession(sql, j.session, "ended", now, {
              why: `failed: ${result.error ?? "the runner couldn't start it"}`,
            }),
      );
      break;
    case "start":
      moved.push(
        result.ok
          ? moveSession(sql, j.session, "running", now, opts)
          : moveSession(sql, j.session, "ended", now, {
              why: `failed: ${result.error ?? "the runner couldn't start it"}`,
            }),
      );
      break;
    case "wake":
      // A wake that failed leaves the session asleep, to be woken again.
      moved.push(
        moveSession(
          sql,
          j.session,
          result.ok ? "running" : "asleep",
          now,
          opts,
        ),
      );
      break;
    case "fresh":
      if (j.spec.ends !== undefined)
        moved.push(
          moveSession(sql, j.spec.ends, "ended", now, {
            why: "renewed",
            kept: result.kept,
          }),
        );
      moved.push(
        result.ok
          ? moveSession(sql, j.session, "running", now, opts)
          : moveSession(sql, j.session, "ended", now, {
              why: `failed: ${result.error ?? "the runner couldn't start it"}`,
            }),
      );
      break;
    case "stop":
      moved.push(
        moveSession(sql, j.session, "ended", now, {
          why: "stopped",
          kept: result.kept,
        }),
      );
      break;
    case "retire":
      moved.push(
        moveSession(sql, j.session, "ended", now, {
          kept: result.kept,
          why: result.ok
            ? "retired"
            : `retired; its folder was kept: ${result.error ?? "the runner couldn't keep its work"}`,
        }),
      );
      if (result.ok) sql.exec("DELETE FROM folders WHERE agent = ?", j.agent);
      break;
  }
  prune(sql, now);
  return moved.filter((m): m is QueueSession => m !== undefined);
}

/**
 * The runner's answer to job `id`. Its sessions move; the moves, or null when there's no such
 * job. An answer to a job already done changes nothing (a retried ack).
 */
export function ackJob(
  sql: SqlStorage,
  id: string,
  result: JobResult,
  now: number,
): { job: StoredJob; moved: QueueSession[] } | null {
  const j = job(sql, id);
  if (j === undefined) return null;
  if (j.state === "done") return { job: j, moved: [] };
  const moved = finish(sql, j, result, now);
  return { job: job(sql, id)!, moved };
}

/** Keep the done jobs and ended sessions bounded: a few rows each time something finishes. */
function prune(sql: SqlStorage, now: number): void {
  const gone = sql
    .exec<{ done_at: number | null }>(
      "DELETE FROM jobs WHERE seq IN (SELECT seq FROM jobs WHERE state = 'done' ORDER BY done_at DESC LIMIT 20 OFFSET ?) RETURNING done_at",
      KEEP_DONE,
    )
    .toArray()
    .flatMap((g) => (g.done_at !== null ? [g.done_at] : []));
  if (gone.length > 0)
    sql.exec(
      "INSERT INTO jobs_pruned (one, before) VALUES (1, ?) ON CONFLICT (one) DO UPDATE SET before = max(before, excluded.before)",
      Math.max(...gone),
    );
  sql.exec(
    "DELETE FROM sessions WHERE id IN (SELECT id FROM sessions WHERE state = 'ended' AND since < ? LIMIT 20)",
    now - ENDED_KEEP_MS,
  );
}

/** The runner says a session went to sleep or woke on its own. The move, or undefined. */
export function sessionState(
  sql: SqlStorage,
  id: string,
  state: "running" | "asleep",
  now: number,
): { found: boolean; moved: QueueSession | undefined } {
  const s = session(sql, id);
  if (s === undefined) return { found: false, moved: undefined };
  // Only a live session sleeps or wakes: one starting waits for its start's ack, one stopping for its stop's.
  if (s.state !== "running" && s.state !== "asleep")
    return { found: true, moved: undefined };
  return { found: true, moved: moveSession(sql, id, state, now) };
}

/**
 * The runner's reconcile. What it holds is compared with what this queue holds: a session ended
 * here but live there is to stop; one unknown here is reported back; one the runner says ended
 * has ended. Leaving a session out says only that it isn't running there: a running one is
 * asleep, an asleep one stays so. An asleep session is an exited process a runner that restarted
 * may not see, and ending it on an omission would lose the agent's memory (a fresh start replaces
 * a resume); githost is the record of what's asleep. Folders are replaced whole.
 */
export function reconcile(
  sql: SqlStorage,
  report: Report,
  now: number,
): { answer: ReportAnswer; moved: QueueSession[] } {
  sql.exec(
    "UPDATE runner SET seen_at = ?, disk_free = ?",
    now,
    report.disk_free ?? null,
  );
  sql.exec("DELETE FROM folders");
  for (const f of report.folders)
    sql.exec(
      "INSERT INTO folders (agent, bytes, at) VALUES (?, ?, ?) ON CONFLICT (agent) DO UPDATE SET bytes = excluded.bytes",
      f.agent.toLowerCase(),
      f.bytes,
      now,
    );
  const stop: string[] = [];
  const unknown: string[] = [];
  const moved: QueueSession[] = [];
  const held = new Set<string>();
  for (const s of report.sessions) {
    const mine = session(sql, s.session);
    if (s.state !== "ended") held.add(s.session);
    if (mine === undefined) {
      if (s.state !== "ended") unknown.push(s.session);
      continue;
    }
    if (mine.state === "ended") {
      if (s.state !== "ended") stop.push(s.session);
      continue;
    }
    // Starting and stopping wait for their jobs' answers.
    if (mine.state === "starting" || mine.state === "stopping") continue;
    // So does a session with a job in flight (a wake leased since the runner took this snapshot):
    // the report may be older than the lease, and its ack says where the session is.
    if (s.state !== "ended" && inFlight(sql, s.session)) continue;
    const m =
      s.state === "ended"
        ? moveSession(sql, s.session, "ended", now, {
            why: s.why ?? "ended on the runner",
          })
        : moveSession(sql, s.session, s.state, now, {
            nativeId: s.native_id,
          });
    if (m !== undefined) moved.push(m);
  }
  // Running here, not held there, and no job in flight for it: asleep (its process exited).
  for (const s of liveSessions(sql)) {
    if (s.state !== "running") continue;
    if (held.has(s.id)) continue;
    if (inFlight(sql, s.id)) continue;
    const m = moveSession(sql, s.id, "asleep", now);
    if (m !== undefined) moved.push(m);
  }
  return { answer: { stop, unknown }, moved };
}

/** Whether a job for the session is queued or leased, not yet answered. */
function inFlight(sql: SqlStorage, session: string): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM jobs WHERE session = ? AND state != 'done' LIMIT 1",
        session,
      )
      .toArray().length > 0
  );
}

/** The folders the runner last reported (at most REPORT_MAX_FOLDERS). */
export function folders(
  sql: SqlStorage,
): { agent: string; bytes: number; at: number }[] {
  return sql
    .exec<R<{ agent: string; bytes: number; at: number }>>(
      "SELECT agent, bytes, at FROM folders ORDER BY agent LIMIT 500",
    )
    .toArray();
}
