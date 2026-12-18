// The jobs aspect's tables: the jobs githost asks of the runner, their leases, and the retention
// mark. Only this module writes them. Every read is bounded.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../../migrations/runner-queue/jobs/0001-jobs.sql";
import type { Migration } from "@githost/lib/migrate";
import type * as RunnerQueue from "../runner-queue.ts";
import { readResult, readSpec } from "../stored.ts";

const jobsMigrations: readonly Migration[] = [
  { aspect: "jobs", version: 1, name: "jobs", sql: migration0001 },
];

/** How long a taken job is the runner's before it's offered again. */
const LEASE_MS = 120_000;
/** Leases a job may lapse before it fails, as the runner's answer would. */
const MAX_TRIES = 10;
/**
 * How long past its lease a taken job may go unanswered before it fails, however few times it was
 * taken. A runner holding a job it's still working on doesn't take it again, so a hung one would be
 * held forever, and every job of its agent's after it (a stop) behind it. Past githostd's longest
 * step before an answer, a clone of 15 minutes.
 */
const SILENT_MS = 20 * 60_000;
/** Done jobs kept for the runner's page. */
const KEEP_DONE = 200;
/** Most jobs waiting at once on one runner; past it, enqueue refuses. */
const MAX_OPEN_JOBS = 1_000;

/** Jobs that take a place among the runner's running sessions: they wait while it's full. */
const NEEDS_ROOM: readonly RunnerQueue.JobKind[] = ["start", "wake", "resume"];

type JobRow = {
  readonly seq: number;
  readonly id: string;
  readonly kind: RunnerQueue.JobKind;
  readonly agentId: number;
  readonly agentLogin: string;
  readonly session: string;
  readonly spec: string;
  readonly state: "queued" | "leased" | "done";
  readonly leaseUntil: number | null;
  readonly tries: number;
  readonly createdAt: number;
  readonly doneAt: number | null;
  readonly result: string | null;
};

const COLUMNS =
  "seq, job_id AS id, kind, agent_id AS agentId, agent_login AS agentLogin, session, spec, state, " +
  "lease_until AS leaseUntil, tries, created_at AS createdAt, done_at AS doneAt, result";

/** A job as the contract shows it. */
function stored(r: JobRow): RunnerQueue.StoredJob {
  return {
    id: r.id,
    kind: r.kind,
    agentId: r.agentId,
    session: r.session,
    state: r.state,
    tries: r.tries,
    createdAt: r.createdAt,
    doneAt: r.doneAt,
    result: r.result === null ? null : readResult(r.result),
    spec: readSpec(r.spec),
  };
}

function selectJob(sql: SqlStorage, id: string): JobRow | undefined {
  return sql
    .exec<JobRow>("SELECT " + COLUMNS + " FROM jobs WHERE job_id = ?", id)
    .toArray()[0];
}

/** The newest jobs, open and done (1 to 100). */
function selectRecent(sql: SqlStorage, limit: number): JobRow[] {
  return sql
    .exec<JobRow>(
      "SELECT " + COLUMNS + " FROM jobs ORDER BY seq DESC LIMIT ?",
      Math.max(1, Math.min(limit, 100)),
    )
    .toArray();
}

function countOpen(sql: SqlStorage): number {
  return sql
    .exec<{ readonly n: number }>(
      "SELECT count(*) AS n FROM jobs WHERE state != 'done'",
    )
    .one().n;
}

/** The agent the session's newest job was for, as a runner is told it. */
function selectAgent(
  sql: SqlStorage,
  session: string,
): RunnerQueue.JobAgent | undefined {
  const row = sql
    .exec<JobRow>(
      "SELECT " +
        COLUMNS +
        " FROM jobs WHERE session = ? ORDER BY seq DESC LIMIT 1",
      session,
    )
    .toArray()[0];
  return row === undefined ? undefined : readSpec(row.spec).agent;
}

/** A job of that kind for the session not yet answered: many ask for one, and it's done once. */
function selectWaiting(
  sql: SqlStorage,
  session: string,
  kind: RunnerQueue.JobSpec["kind"],
): string | undefined {
  return sql
    .exec<{ readonly id: string }>(
      "SELECT job_id AS id FROM jobs WHERE session = ? AND kind = ? AND state != 'done' LIMIT 1",
      session,
      kind,
    )
    .toArray()[0]?.id;
}

/** The job that opened the session (its start, resume or renewal), in whatever state, if kept. */
function selectOpening(sql: SqlStorage, session: string): string | undefined {
  return sql
    .exec<{ readonly id: string }>(
      "SELECT job_id AS id FROM jobs WHERE session = ? AND kind IN ('start', 'resume', 'fresh') ORDER BY seq LIMIT 1",
      session,
    )
    .toArray()[0]?.id;
}

/** The session's start, resume, renewal or wake, when no runner has ever taken it. */
function selectUntaken(sql: SqlStorage, session: string): JobRow | undefined {
  return sql
    .exec<JobRow>(
      "SELECT " +
        COLUMNS +
        " FROM jobs WHERE session = ? AND kind IN ('start', 'resume', 'fresh', 'wake') AND state = 'queued' ORDER BY seq LIMIT 1",
      session,
    )
    .toArray()[0];
}

/** Whether a job for the session is queued or leased, not yet answered. */
function inFlight(sql: SqlStorage, session: string): boolean {
  return (
    sql
      .exec<{ readonly one: number }>(
        "SELECT 1 AS one FROM jobs WHERE session = ? AND state != 'done' LIMIT 1",
        session,
      )
      .toArray().length > 0
  );
}

/** How many jobs for `session` aren't done. */
function countOpenFor(sql: SqlStorage, session: string): number {
  return sql
    .exec<{ readonly n: number }>(
      "SELECT count(*) AS n FROM jobs WHERE session = ? AND state != 'done'",
      session,
    )
    .one().n;
}

function insertJob(
  sql: SqlStorage,
  job: {
    readonly id: string;
    readonly agentId: number;
    readonly spec: RunnerQueue.JobSpec;
  },
  now: number,
): JobRow {
  return sql
    .exec<JobRow>(
      "INSERT INTO jobs (job_id, kind, agent_id, agent_login, session, spec, state, created_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, 'queued', ?) RETURNING " +
        COLUMNS,
      job.id,
      job.spec.kind,
      job.agentId,
      job.spec.agent.login.toLowerCase(),
      job.spec.session,
      JSON.stringify(job.spec),
      now,
    )
    .one();
}

/**
 * Places taken: sessions running, and starts the runner has taken but not answered. A start still
 * queued takes none: it's what waits for a place.
 */
function busy(sql: SqlStorage): number {
  return sql
    .exec<{ readonly n: number }>(
      "SELECT (SELECT count(*) FROM sessions WHERE state = 'running') + " +
        "(SELECT count(*) FROM jobs WHERE state = 'leased' AND kind IN ('start', 'resume')) AS n",
    )
    .one().n;
}

/**
 * The next job the runner may take at `now`: stops and retires first, so nothing new starts ahead
 * of one, then in seq order; one at a time per agent (a stop never overtakes its agent's start), queued or with its lease lapsed; one needing room only if `room`.
 */
function selectNext(
  sql: SqlStorage,
  now: number,
  room: number,
): JobRow | undefined {
  return sql
    .exec<JobRow>(
      "SELECT " +
        COLUMNS +
        " FROM jobs j WHERE j.state != 'done' AND (j.state = 'queued' OR j.lease_until <= ?) " +
        "AND NOT EXISTS (SELECT 1 FROM jobs e WHERE e.agent_id = j.agent_id AND e.state != 'done' " +
        "AND e.seq < j.seq) AND (j.kind NOT IN (" +
        NEEDS_ROOM.map(() => "?").join(", ") +
        ") OR ? > 0) ORDER BY j.kind IN ('stop', 'retire') DESC, j.seq LIMIT 1",
      now,
      ...NEEDS_ROOM,
      room,
    )
    .toArray()[0];
}

function lease(sql: SqlStorage, seq: number, until: number): JobRow {
  return sql
    .exec<JobRow>(
      "UPDATE jobs SET state = 'leased', lease_until = ?, tries = tries + 1 WHERE seq = ? RETURNING " +
        COLUMNS,
      until,
      seq,
    )
    .one();
}

/**
 * The container that held these leases has ended, and nothing it took will be answered: each job is
 * queued again, to be the next container's first take. Queued, not left leased: a lease, lapsed or
 * not, would be failed SILENT_MS on as never answered, and a leased start would hold its own place.
 */
function releaseHeld(sql: SqlStorage): JobRow[] {
  return sql
    .exec<JobRow>(
      "UPDATE jobs SET state = 'queued', lease_until = NULL WHERE state = 'leased' RETURNING " +
        COLUMNS,
    )
    .toArray();
}

/** Leases that lapsed for the last time, or SILENT_MS ago (at most 20 a call). */
function selectDead(sql: SqlStorage, now: number): JobRow[] {
  return sql
    .exec<JobRow>(
      "SELECT " +
        COLUMNS +
        " FROM jobs WHERE state = 'leased' AND (lease_until <= ? AND tries >= ? OR lease_until <= ?) LIMIT 20",
      now,
      MAX_TRIES,
      now - SILENT_MS,
    )
    .toArray();
}

/** Whether the runner runs a session or holds a job: what its death would strand. Two index probes. */
function holdsAnything(sql: SqlStorage): boolean {
  return (
    sql
      .exec<{ readonly n: number }>(
        "SELECT EXISTS (SELECT 1 FROM sessions WHERE state != 'ended' AND state = 'running') OR " +
          "EXISTS (SELECT 1 FROM jobs WHERE state != 'done' AND state = 'leased') AS n",
      )
      .one().n === 1
  );
}

/** Pushed leases past their hold (a socket's runner never answered), at most 20 a call; live rows only. */
function selectLapsed(sql: SqlStorage, now: number): JobRow[] {
  return sql
    .exec<JobRow>(
      "SELECT " +
        COLUMNS +
        " FROM jobs WHERE state != 'done' AND state = 'leased' AND lease_until <= ? ORDER BY seq LIMIT 20",
      now,
    )
    .toArray();
}

/**
 * Every job the runner holds and hasn't answered, held until `until` from now, oldest first: what a
 * socket that connects anew is handed again. A lapsed lease too: one it took over HTTP before (LEASE_MS)
 * may still be running there, and a pushed job's lapse is a failure. Bounded by what one runner holds at
 * once (its capacity's opening jobs and the stops ahead of them).
 */
function renewHeld(sql: SqlStorage, until: number): JobRow[] {
  return sql
    .exec<JobRow>(
      "UPDATE jobs SET lease_until = ? WHERE state != 'done' AND state = 'leased' RETURNING " +
        COLUMNS,
      until,
    )
    .toArray()
    .sort((a, b) => a.seq - b.seq);
}

/** The jobs nobody holds, oldest first (at most 20 a call): queued, or their lease lapsed. */
function selectTakeable(sql: SqlStorage, now: number): JobRow[] {
  return sql
    .exec<JobRow>(
      "SELECT " +
        COLUMNS +
        " FROM jobs WHERE state = 'queued' OR (state = 'leased' AND lease_until <= ?) " +
        "ORDER BY seq LIMIT 20",
      now,
    )
    .toArray();
}

/** When the first lease still held lapses; undefined when none is held. */
function selectNextLapse(sql: SqlStorage): number | undefined {
  return (
    sql
      .exec<{ readonly at: number | null }>(
        "SELECT min(lease_until) AS at FROM jobs WHERE state = 'leased'",
      )
      .one().at ?? undefined
  );
}

function markDone(
  sql: SqlStorage,
  id: string,
  result: RunnerQueue.JobResult,
  now: number,
): JobRow {
  return sql
    .exec<JobRow>(
      "UPDATE jobs SET state = 'done', done_at = ?, result = ?, lease_until = NULL WHERE job_id = ? " +
        "RETURNING " +
        COLUMNS,
      now,
      JSON.stringify(result),
      id,
    )
    .one();
}

/** Done jobs past KEEP_DONE go, 20 a call, and the newest gone is remembered. */
function pruneDone(sql: SqlStorage): void {
  const gone = sql
    .exec<{ readonly doneAt: number | null }>(
      "DELETE FROM jobs WHERE seq IN (SELECT seq FROM jobs WHERE state = 'done' " +
        "ORDER BY done_at DESC LIMIT 20 OFFSET ?) RETURNING done_at AS doneAt",
      KEEP_DONE,
    )
    .toArray()
    .flatMap((g) => (g.doneAt === null ? [] : [g.doneAt]));
  if (gone.length > 0)
    sql
      .exec<{ readonly before: number }>(
        "INSERT INTO jobs_pruned (k, before) VALUES (1, ?) " +
          "ON CONFLICT (k) DO UPDATE SET before = max(before, excluded.before) RETURNING before",
        Math.max(...gone),
      )
      .toArray();
}

function selectPrunedBefore(sql: SqlStorage): number | null {
  return (
    sql
      .exec<{ readonly before: number }>(
        "SELECT before FROM jobs_pruned WHERE k = 1",
      )
      .toArray()[0]?.before ?? null
  );
}

/** How many jobs the runner could take now (for the channel's ready frame). */
function countQueued(sql: SqlStorage, now: number): number {
  return sql
    .exec<{ readonly n: number }>(
      "SELECT count(*) AS n FROM jobs WHERE state = 'queued' OR (state = 'leased' AND lease_until <= ?)",
      now,
    )
    .one().n;
}

/** Jobs waiting to be taken that end a session (stop, retire): a container is started for those always. */
function countQueuedEnds(sql: SqlStorage, now: number): number {
  return sql
    .exec<{ readonly n: number }>(
      "SELECT count(*) AS n FROM jobs WHERE kind IN ('stop', 'retire', 'remove') AND " +
        "(state = 'queued' OR (state = 'leased' AND lease_until <= ?))",
      now,
    )
    .one().n;
}

export type { JobRow };
export {
  countQueuedEnds,
  selectAgent,
  holdsAnything,
  renewHeld,
  selectLapsed,
  KEEP_DONE,
  LEASE_MS,
  MAX_OPEN_JOBS,
  MAX_TRIES,
  SILENT_MS,
  jobsMigrations as migrations,
  busy,
  countOpen,
  countOpenFor,
  countQueued,
  inFlight,
  insertJob,
  lease,
  markDone,
  pruneDone,
  releaseHeld,
  selectDead,
  selectJob,
  selectNext,
  selectNextLapse,
  selectTakeable,
  selectWaiting,
  selectOpening,
  selectUntaken,
  selectPrunedBefore,
  selectRecent,
  stored,
};
