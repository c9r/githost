// CI state, inside the Repo DO (shared decision 4: the Repo DO holds checks). The Repo DO's one
import type {
  DurableObjectStorage,
  SqlStorage,
} from "@cloudflare/workers-types";
import { cutText } from "../text-cut";
import { isJsonObject, type Json, type JsonObject } from "../json";
// delegating method, `ci(op, args)`, lands in `ciOp` here, so repo.ts barely changes.
//
// Everything here is SQL in the DO's own SQLite: no subrequests, and every list is a page.
// Every state change appends its event (events.ts) in the same transaction.
//
// Tables: ci_workflows (seen paths), ci_runs, ci_checks (jobs and agents' own check runs, one
// id space, since a job *is* a check run), ci_suites (one per workflow run; one per creator and
// commit for agents' check runs), ci_statuses, ci_secrets (write-only), ci_dispatches (what was
// sent to the runner, kept for re-runs), ci_events, ci_actors (login → GitHub type).

import * as PlansCi from "../plans/plans-ci";
import { conditionalTag, ifNoneMatchHas } from "../api/etag";
import { type ChainLink, roleOf, type Subject } from "../auth/can";
import { policyFor } from "../repo/access";
import type { Env } from "../env";
import {
  artifactOp,
  expireArtifacts,
  MAX_RETENTION_DAYS,
  nextExpiry,
} from "./artifacts";
import {
  annotationsForSha,
  appendAnnotations,
  listAnnotations,
  MAX_FOR_SHA,
  migrateAnnotations,
  runnerAnnotations,
  type Annotation,
} from "./annotations";
import { CACHE_SCHEMA, cacheOp } from "./cache";
import type { Refusal } from "./runner";
import { MAX_JOB_TOKEN_MS, capPerms, mintJobToken } from "../auth/jobtoken";
import {
  CONCURRENCY_SCHEMA,
  acquireForRun,
  concurrencyOp,
  jobCancelled,
  registeredAgain,
  sweepConcurrency,
} from "./concurrency";
import type { NotifySpec } from "../events/emit";
import { ciEventsPrunedThrough, emit } from "./events";
import { readCheckArchive, retentionDays, setRetentionDays } from "./retention";
import { alarmBy, retainBy } from "../retention";
import * as Uploads from "../repo/uploads";
import { headChecksChanged } from "../pulls/store";
import { approveRun, askRunApproval } from "../repo/decisions";
import { b64, newKeyPair, sealOpen, unb64 } from "./sealed";
import { atRest, openPlainOnly, type AtRest } from "./at-rest";
import {
  RUNNER_APP_ID,
  type Base,
  type CheckRow,
  type RunRow,
  type StatusRow,
  type SuiteRow,
  type WorkflowRow,
  baseFor,
  checkRun,
  closeSteps,
  repository as repoObject,
  checkSuite,
  job,
  run,
  status as statusShape,
  steps,
  workflow,
} from "./shape";

/** A run whose runner sends nothing for this long is failed by the watchdog (alarm). */
export const STALL_MS = 10 * 60_000;
export const MAX_JOBS = 256;
export const MAX_STEPS = 1000;
export const MAX_SECRETS = 100;
/** Configuration variables (actions/variables), as GitHub limits them: 500 per repository, 48 KiB each, 256 KiB in all. */
export const MAX_VARIABLES = 500;
export const MAX_VARIABLE_BYTES = 48 * 1024;
export const MAX_VARIABLES_TOTAL = 256 * 1024;
export const MAX_SECRET_BYTES = 48 * 1024;
export const MAX_STATUSES_PER_SHA = 1000;
export const MAX_CHECKS_PER_SHA = 1000;
/** Watchdog work per alarm: runs failed per step (more re-arm the alarm). */
const WATCHDOG_BATCH = 20;
/** Dispatches kept for re-runs once their run registers its own copy. */
const DISPATCH_KEEP_MS = 7 * 24 * 3600_000;
/**
 * Dispatches the runner hasn't taken (down, starting, refusing) wait in ci_dispatches as
 * `pending`; the Repo DO's alarm sends at most this many per invocation (two subrequests each with plans on:
 * the Account's admitCompute and the dispatch).
 */
export const DISPATCH_RETRY_BATCH = 4;
/** Backoff between tries of a pending dispatch: 15 s, 30 s, 1 min, 2 min, then every 5 min. */
export const retryDelay = (tries: number) =>
  Math.min(15_000 * 2 ** Math.max(0, tries - 1), 5 * 60_000);
/** A dispatch no runner has taken for this long fails its run (with a job saying why). */
export const DISPATCH_HORIZON_MS = 6 * 3600_000;
/** Dispatches of one repository in flight at once, unless CI_MAX_INFLIGHT_DISPATCHES says otherwise (0: no limit). */
export const MAX_INFLIGHT_DISPATCHES = 20;
/** A dispatch the runner took but registered no run for (no workflow matched) stops counting after this. */
const INFLIGHT_NO_RUN_MS = 10 * 60_000;
export function maxInFlight(
  env: Pick<Env, "CI_MAX_INFLIGHT_DISPATCHES">,
): number {
  const n = Number(env.CI_MAX_INFLIGHT_DISPATCHES ?? MAX_INFLIGHT_DISPATCHES);
  return Number.isInteger(n) && n >= 0 ? n : MAX_INFLIGHT_DISPATCHES;
}
const waiting = (n: number) =>
  `waiting: this repository already has ${n} dispatches in progress, the most it runs at once`;
/** A new dispatch is the API's to send first; the alarm only looks after this long. */
const FIRST_TRY_MS = 60_000;

export const RUN_CONCLUSIONS = [
  "success",
  "failure",
  "cancelled",
  "skipped",
  "timed_out",
] as const;
export const CHECK_CONCLUSIONS = [
  "action_required",
  "cancelled",
  "failure",
  "neutral",
  "success",
  "skipped",
  "stale",
  "timed_out",
] as const;
export const STATUS_STATES = [
  "error",
  "failure",
  "pending",
  "success",
] as const;

export type CiError = {
  $error: number;
  message: string;
};
export const err = (status: number, message: string): CiError => ({
  $error: status,
  message,
});
export const isErr = (v: unknown): v is CiError =>
  v !== null && typeof v === "object" && "$error" in v;

export type Dispatch = {
  dispatchId: string;
  repo: string;
  event: string;
  sha: string;
  ref: string;
  before?: string | undefined;
  actor: string;
  pr?:
    | {
        number: number;
        baseRef: string;
        baseSha: string;
        headRef: string;
        action?: string | undefined;
        fork?: boolean | undefined;
        /** For a fork: the pull request's author (approval is decided on them, live: holdsFork), and the head repository. */
        author?: string | undefined;
        headRepo?: string | undefined;
        /** The pull request's title when the event was sent: the run's display_title, as on GitHub. */
        title?: string | undefined;
      }
    | undefined;
  inputs?: JsonObject | undefined;
  workflow?: string | undefined;
  rerun?: { runId: number; jobs?: string[] | undefined } | undefined;
  /** The repository's configuration variables when the dispatch was made (the `vars` context). */
  vars?: Record<string, string> | undefined;
  /** A push's head commit subject, from the runner's registration: the run's display_title. */
  headTitle?: string | undefined;
  /** A `merge_group` dispatch (sha and ref are the group's head): the branch it merges into. */
  mergeGroup?: { baseRef: string; baseSha: string } | undefined;
  /**
   * Not stored or sent: set on a new dispatch when the repository already has its most in flight
   * (inFlight). Its maker doesn't send it; it waits, pending, for the alarm, with this reason.
   */
  held?: string | undefined;
};

export interface Who {
  login: string;
  type: string; // GitHub's: "Bot" for agents, "User" for people
  /** The account id and a Bot's owner, when the caller is a Subject (delegation's author rule). */
  id?: number;
  owner?: string | null;
  ownerId?: number | null;
  /** That owner's type, when known (`agent_owner.type`). */
  ownerType?: string | null;
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS ci_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS ci_actors (login TEXT PRIMARY KEY, type TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS ci_workflows (
    id INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS ci_dispatches (id TEXT PRIMARY KEY, body TEXT NOT NULL, at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS ci_suites (
    id INTEGER PRIMARY KEY AUTOINCREMENT, head_sha TEXT NOT NULL, head_branch TEXT,
    creator TEXT NOT NULL, run_id INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS ci_suites_sha ON ci_suites(head_sha, id);
  CREATE TABLE IF NOT EXISTS ci_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT, workflow_id INTEGER NOT NULL, run_number INTEGER NOT NULL,
    attempt INTEGER NOT NULL, dispatch_id TEXT NOT NULL, dispatch TEXT NOT NULL, event TEXT NOT NULL,
    sha TEXT NOT NULL, ref TEXT NOT NULL, actor TEXT NOT NULL, triggering_actor TEXT NOT NULL,
    status TEXT NOT NULL, conclusion TEXT, suite_id INTEGER NOT NULL,
    cancel_requested INTEGER NOT NULL DEFAULT 0, rerun_jobs TEXT,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, run_started_at INTEGER NOT NULL,
    last_seen INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS ci_runs_wf ON ci_runs(workflow_id, id);
  CREATE INDEX IF NOT EXISTS ci_runs_sha ON ci_runs(sha);
  CREATE INDEX IF NOT EXISTS ci_runs_live ON ci_runs(status, last_seen);
  CREATE TABLE IF NOT EXISTS ci_checks (
    id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, run_id INTEGER, attempt INTEGER,
    job_key TEXT, needs TEXT, suite_id INTEGER NOT NULL, head_sha TEXT NOT NULL, head_branch TEXT,
    name TEXT NOT NULL, status TEXT NOT NULL, conclusion TEXT, steps TEXT,
    started_at INTEGER, completed_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    creator TEXT NOT NULL, details_url TEXT, external_id TEXT, output TEXT,
    log_job INTEGER, log_parts INTEGER NOT NULL DEFAULT 0, log_stored INTEGER NOT NULL DEFAULT 0);
  CREATE INDEX IF NOT EXISTS ci_checks_sha ON ci_checks(head_sha, name, id);
  CREATE INDEX IF NOT EXISTS ci_checks_run ON ci_checks(run_id, attempt, id);
  CREATE INDEX IF NOT EXISTS ci_checks_suite ON ci_checks(suite_id, id);
  CREATE TABLE IF NOT EXISTS ci_statuses (
    id INTEGER PRIMARY KEY AUTOINCREMENT, sha TEXT NOT NULL, context TEXT NOT NULL, state TEXT NOT NULL,
    description TEXT, target_url TEXT, creator TEXT NOT NULL, created_at INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS ci_statuses_sha ON ci_statuses(sha, context, id);
  CREATE TABLE IF NOT EXISTS ci_variables (name TEXT PRIMARY KEY, value TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS ci_secrets (
    name TEXT PRIMARY KEY, value TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS ci_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL, action TEXT, actor TEXT NOT NULL,
    at INTEGER NOT NULL, payload TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS ci_artifacts (
    id INTEGER PRIMARY KEY AUTOINCREMENT, run_id INTEGER NOT NULL, attempt INTEGER NOT NULL, job_id INTEGER NOT NULL,
    name TEXT NOT NULL, size INTEGER NOT NULL, digest TEXT, status TEXT NOT NULL, overwrite INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS ci_artifacts_run ON ci_artifacts(run_id, name, id);
  CREATE INDEX IF NOT EXISTS ci_artifacts_due ON ci_artifacts(status, expires_at);
  CREATE TABLE IF NOT EXISTS ci_summaries (job_id INTEGER PRIMARY KEY, bytes INTEGER NOT NULL, at INTEGER NOT NULL);
`;

/** Runs a runner has taken: the watchdog leaves runs whose dispatch is still pending alone. */
const TAKEN =
  "dispatch_id NOT IN (SELECT id FROM ci_dispatches WHERE state = 'pending')";

/** The stand-in job of a run waiting for approval (holdsFork): its check shows on the PR. */
export const APPROVAL_JOB = "(approval)";

type VariableRow = {
  name: string;
  value: string;
  created_at: number;
  updated_at: number;
};
const variableShape = (v: VariableRow) => ({
  name: v.name,
  value: v.value,
  created_at: new Date(v.created_at).toISOString().replace(/\.\d{3}Z$/, "Z"),
  updated_at: new Date(v.updated_at).toISOString().replace(/\.\d{3}Z$/, "Z"),
});

const ready = new WeakSet<SqlStorage>();
/** After the Repo DO wipes its storage (a deleted repository): the tables must be made again. */
export function forgetSchema(sql: SqlStorage): void {
  ready.delete(sql);
}
/** The Repo DO made CI's tables through its migrations (repo/schema.ts): nothing to do here. */
export function markSchemaReady(sql: SqlStorage): void {
  ready.add(sql);
}
/**
 * CI's tables as they stood when versions began: step 1 of the Repo DO's migrations
 * (repo/schema.ts), and the lazy make for unit tests that use a bare storage. Frozen: a new CI
 * table or column is a new step in repo/schema.ts.
 */
export function ensureSchema(sql: SqlStorage): void {
  if (ready.has(sql)) return;
  sql.exec(SCHEMA);
  // Pending dispatches (added after the table): state pending | sent | cancelled | failed.
  const cols = new Set(
    sql
      .exec<{ name: string }>(
        "SELECT name FROM pragma_table_info('ci_dispatches')",
      )
      .toArray()
      .map((c) => c.name),
  );
  if (!cols.has("state")) {
    sql.exec(`ALTER TABLE ci_dispatches ADD COLUMN state TEXT NOT NULL DEFAULT 'sent';
      ALTER TABLE ci_dispatches ADD COLUMN tries INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE ci_dispatches ADD COLUMN next_at INTEGER;
      ALTER TABLE ci_dispatches ADD COLUMN error TEXT;
      ALTER TABLE ci_dispatches ADD COLUMN run_id INTEGER;`);
  }
  sql.exec(
    "CREATE INDEX IF NOT EXISTS ci_dispatches_due ON ci_dispatches(state, next_at)",
  );
  try {
    // The event a dispatch came from (push, pull_request): the trigger's idempotency key.
    sql.exec("ALTER TABLE ci_dispatches ADD COLUMN event_id TEXT");
  } catch {
    // already there
  }
  sql.exec(
    "CREATE UNIQUE INDEX IF NOT EXISTS ci_dispatches_event ON ci_dispatches(event_id)",
  );
  // What each dispatch registered, per workflow: a repeated registration gets the same answer.
  sql.exec(`CREATE TABLE IF NOT EXISTS ci_registrations (
    dispatch_id TEXT NOT NULL, workflow_path TEXT NOT NULL, run_id INTEGER NOT NULL, attempt INTEGER NOT NULL,
    PRIMARY KEY (dispatch_id, workflow_path))`);
  sql.exec(CONCURRENCY_SCHEMA);
  sql.exec(CACHE_SCHEMA);
  migrateAnnotations(sql);
  try {
    // A job's token permissions (JSON, auth/jobtoken.ts names), from its workflow's `permissions:`.
    sql.exec("ALTER TABLE ci_checks ADD COLUMN perms TEXT");
  } catch {
    // already there
  }
  try {
    // Who approved a fork run that waited for approval (holdsFork), and when.
    sql.exec(
      "ALTER TABLE ci_runs ADD COLUMN approved_by TEXT; ALTER TABLE ci_runs ADD COLUMN approved_at INTEGER;",
    );
  } catch {
    // already there
  }
  ready.add(sql);
}

const RUN_SELECT = `SELECT r.*, w.path AS workflow_path, w.name AS workflow_name,
  COALESCE(a.type, 'Bot') AS actor_type, COALESCE(t.type, 'Bot') AS triggering_actor_type,
  d.state AS dispatch_state, d.tries AS dispatch_tries, d.next_at AS dispatch_next_at, d.error AS dispatch_error
  FROM ci_runs r JOIN ci_workflows w ON w.id = r.workflow_id
  LEFT JOIN ci_dispatches d ON d.id = r.dispatch_id
  LEFT JOIN ci_actors a ON a.login = r.actor LEFT JOIN ci_actors t ON t.login = r.triggering_actor`;
const CHECK_SELECT = `SELECT c.*, COALESCE(a.type, 'Bot') AS creator_type, a.owner AS creator_owner, a.owner_type AS creator_owner_type, w.name AS workflow_name, r.event AS run_event, sm.bytes AS summary_bytes
  FROM ci_checks c LEFT JOIN ci_actors a ON a.login = c.creator
  LEFT JOIN ci_summaries sm ON sm.job_id = COALESCE(c.log_job, c.id)
  LEFT JOIN ci_runs r ON r.id = c.run_id LEFT JOIN ci_workflows w ON w.id = r.workflow_id`;

/**
 * The check runs a commit's lists show (`latest`): not a job of an earlier attempt, nor an older
 * check run of the same name in its suite.
 */
const LATEST_CHECK =
  "(c.kind = 'check' AND c.id = (SELECT MAX(d.id) FROM ci_checks d WHERE d.suite_id = c.suite_id AND d.name = c.name AND d.kind = 'check')" +
  " OR c.kind = 'job' AND c.attempt = (SELECT attempt FROM ci_runs WHERE id = c.run_id))";
/**
 * Ours: a check run's place when a list is ordered by state (`sort=state`): failing first (as the
 * rollup counts failing), then in progress, then neutral and skipped, then successful. The same as the rollup's failing and pending; so a page
 * of a commit's many checks never hides a failure behind a later one.
 */
const CHECK_STATE_RANK =
  "CASE WHEN c.status <> 'completed' THEN 1 WHEN c.conclusion IN ('failure', 'timed_out', 'action_required', 'cancelled') THEN 0 WHEN c.conclusion = 'success' THEN 3 ELSE 2 END";
/** A status row with its creator, for statusShape. */
const STATUS_SELECT = `SELECT s.*, s.created_at AS updated_at, COALESCE(a.type, 'Bot') AS creator_type, a.owner AS creator_owner, a.owner_type AS creator_owner_type FROM ci_statuses s LEFT JOIN ci_actors a ON a.login = s.creator`;
/** Each context's latest status at its commit. */
const LATEST_STATUS =
  "s.id = (SELECT MAX(id) FROM ci_statuses t WHERE t.sha = s.sha AND t.context = s.context)";

/** The store as the Repo DO sees it: its SQL, its storage (transactions, alarm), its env. */
/**
 * The Repo DO's storage key (`r<id>`) from its own meta table (repo.ts initRepo). A Repo DO that was
 * never initialized (unit tests that register runs directly) gets `r0`; in production no CI op can
 * reach such a DO (authorize() 404s first).
 */
function storageKeyOf(sql: SqlStorage): string {
  try {
    return (
      sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = 'key'").toArray()[0]
        ?.v ?? "r0"
    );
  } catch {
    return "r0";
  }
}

export class CiStore {
  readonly sql: SqlStorage;
  readonly b: Base;
  readonly repo: string;
  /** The repository's storage key (`r<id>`, the Repo DO's meta "key", set when it was created): CI's R2 prefix. */
  readonly key: string;
  constructor(
    readonly storage: DurableObjectStorage,
    readonly env: Env,
    repo: string,
  ) {
    this.sql = storage.sql;
    ensureSchema(this.sql);
    if (repo !== "" && this.meta("repo") !== repo) this.setMeta("repo", repo);
    this.repo = repo !== "" ? repo : (this.meta("repo") ?? "");
    this.key = storageKeyOf(this.sql);
    // The key is `r<id>` (repo.ts initRepo: storageKey(m.id)), the id GET /repos answers.
    const id = Number(this.key.slice(1));
    this.b = baseFor(
      env.PUBLIC_ORIGIN ?? "",
      this.repo,
      Number.isNaN(id) ? 0 : id,
    );
  }

  meta(k: string): string | undefined {
    return this.sql
      .exec<{ v: string }>("SELECT v FROM ci_meta WHERE k = ?", k)
      .toArray()[0]?.v;
  }
  setMeta(k: string, v: string): void {
    this.sql.exec("INSERT OR REPLACE INTO ci_meta VALUES (?, ?)", k, v);
  }
  private tx<T>(fn: () => T): T {
    return this.storage.transactionSync(fn);
  }
  /** Keep an actor's type, and an agent's owner when the caller says it (a re-run's actor, read
   * back from a row, doesn't: its owner stays). */
  private who(w: Who): void {
    this.sql.exec(
      `INSERT INTO ci_actors (login, type, owner, owner_type) VALUES (?, ?, ?, ?)
       ON CONFLICT(login) DO UPDATE SET type = excluded.type,
         owner = COALESCE(excluded.owner, owner), owner_type = COALESCE(excluded.owner_type, owner_type)`,
      w.login,
      w.type,
      w.type === "Bot" ? (w.owner ?? null) : null,
      w.type === "Bot" ? (w.ownerType ?? null) : null,
    );
  }
  private typeOf(login: string): string {
    return (
      this.sql
        .exec<{ type: string }>(
          "SELECT type FROM ci_actors WHERE login = ?",
          login,
        )
        .toArray()[0]?.type ?? "Bot"
    );
  }

  // ---- refs (the Repo DO's own table, read-only here) ----

  /** A branch, tag, full ref name or commit id → commit id. */
  resolve(ref: string): { ref: string; sha: string } | undefined {
    if (/^[0-9a-f]{40}$/.test(ref)) return { ref, sha: ref };
    for (const name of [ref, `refs/heads/${ref}`, `refs/tags/${ref}`]) {
      const r = this.sql
        .exec<{ oid: string; peeled: string | null }>(
          "SELECT oid, peeled FROM refs WHERE name = ?",
          name,
        )
        .toArray()[0];
      if (r !== undefined) return { ref: name, sha: r.peeled ?? r.oid };
    }
    return undefined;
  }

  // ---- reads ----

  runRow(id: number): RunRow | undefined {
    return this.sql
      .exec<RunRow>(`${RUN_SELECT} WHERE r.id = ?`, id)
      .toArray()[0];
  }
  checkRow(id: number): CheckRow | undefined {
    const c = this.sql
      .exec<CheckRow>(`${CHECK_SELECT} WHERE c.id = ?`, id)
      .toArray()[0];
    return c;
  }
  private jobsOf(runId: number, attempt: number): CheckRow[] {
    return this.sql
      .exec<CheckRow>(
        `${CHECK_SELECT} WHERE c.run_id = ? AND c.attempt = ? ORDER BY c.id`,
        runId,
        attempt,
      )
      .toArray();
  }

  listRuns(
    f: {
      workflow?: string | undefined;
      actor?: string | undefined;
      branch?: string | undefined;
      event?: string | undefined;
      status?: string | undefined;
      head_sha?: string | undefined;
    },
    limit: number,
    offset: number,
  ) {
    const where: string[] = [];
    const args: unknown[] = [];
    if (f.workflow !== undefined) {
      const w = this.workflowRow(f.workflow);
      if (w === undefined) return err(404, "workflow not found");
      where.push("r.workflow_id = ?");
      args.push(w.id);
    }
    if (f.actor !== undefined) {
      where.push("r.actor = ?");
      args.push(f.actor);
    }
    if (f.branch !== undefined) {
      where.push("r.ref = ?");
      args.push(
        f.branch.startsWith("refs/") ? f.branch : `refs/heads/${f.branch}`,
      );
    }
    if (f.event !== undefined) {
      where.push("r.event = ?");
      args.push(f.event);
    }
    if (f.head_sha !== undefined) {
      where.push("r.sha = ?");
      args.push(f.head_sha);
    }
    if (f.status !== undefined) {
      if (
        [
          "queued",
          "in_progress",
          "completed",
          "requested",
          "waiting",
          "pending",
        ].includes(f.status)
      )
        where.push("r.status = ?");
      else where.push("r.conclusion = ?");
      args.push(f.status);
    }
    const w = where.length > 0 ? ` WHERE ${where.join(" AND ")}` : "";
    const total = this.sql
      .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ci_runs r${w}`, ...args)
      .one().n;
    const rows = this.sql
      .exec<RunRow>(
        `${RUN_SELECT}${w} ORDER BY r.id DESC LIMIT ? OFFSET ?`,
        ...args,
        limit,
        offset,
      )
      .toArray();
    return {
      total_count: total,
      workflow_runs: rows.map((r) => run(this.b, r)),
    };
  }

  getRun(id: number) {
    const r = this.runRow(id);
    return r !== undefined
      ? run(this.b, r)
      : err(404, "workflow run not found");
  }

  runJobs(
    runId: number,
    all: boolean,
    attempt: number | undefined,
    limit: number,
    offset: number,
  ) {
    const r = this.runRow(runId);
    if (r === undefined) return err(404, "workflow run not found");
    const cond =
      attempt !== undefined
        ? "c.attempt = ?"
        : all
          ? "1 = 1 AND ? IS NOT NULL"
          : "c.attempt = ?";
    const a = attempt ?? r.attempt;
    const total = this.sql
      .exec<{ n: number }>(
        `SELECT COUNT(*) AS n FROM ci_checks c WHERE c.run_id = ? AND ${cond}`,
        runId,
        a,
      )
      .one().n;
    const rows = this.sql
      .exec<CheckRow>(
        `${CHECK_SELECT} WHERE c.run_id = ? AND ${cond} ORDER BY c.id LIMIT ? OFFSET ?`,
        runId,
        a,
        limit,
        offset,
      )
      .toArray();
    return { total_count: total, jobs: rows.map((j) => job(this.b, j)) };
  }

  getJob(id: number) {
    const j = this.checkRow(id);
    return j !== undefined && j.kind === "job"
      ? job(this.b, j)
      : err(404, "job not found");
  }

  /** The current attempt's jobs and where their whole logs are, for the run's log archive. */
  runLogs(runId: number, max: number) {
    const r = this.runRow(runId);
    if (r === undefined) return err(404, "workflow run not found");
    const jobs = this.jobsOf(runId, r.attempt);
    if (jobs.length > max)
      return err(
        422,
        `this run has ${jobs.length} jobs; the archive holds at most ${max}: read each job's log at actions/jobs/{id}/logs`,
      );
    return {
      run_number: r.run_number,
      attempt: r.attempt,
      jobs: jobs.map((j) => {
        const src = j.log_job !== null ? this.checkRow(j.log_job) : j;
        return {
          id: j.id,
          name: j.name,
          log_job: j.log_job ?? j.id,
          stored: src?.log_stored === 1,
          expired: src !== undefined && src.expired_at !== null,
        };
      }),
    };
  }

  /** Where a job's log is: the job whose R2 keys hold it (re-runs copy jobs), parts, whole. */
  logInfo(id: number) {
    const j = this.checkRow(id);
    if (j === undefined || j.kind !== "job") return err(404, "job not found");
    const src = j.log_job !== null ? this.checkRow(j.log_job) : j;
    return {
      job: j.log_job ?? j.id,
      status: j.status,
      parts: src?.log_parts ?? 0,
      stored: src?.log_stored === 1,
      expired: src !== undefined && src.expired_at !== null,
      days: retentionDays(this.sql),
    };
  }

  private workflowRow(idOrFile: string): WorkflowRow | undefined {
    if (/^\d+$/.test(idOrFile))
      return this.sql
        .exec<WorkflowRow>(
          "SELECT * FROM ci_workflows WHERE id = ?",
          Number(idOrFile),
        )
        .toArray()[0];
    const path = idOrFile.includes("/")
      ? idOrFile
      : `.github/workflows/${idOrFile}`;
    return this.sql
      .exec<WorkflowRow>("SELECT * FROM ci_workflows WHERE path = ?", path)
      .toArray()[0];
  }

  listWorkflows(limit: number, offset: number) {
    const total = this.sql
      .exec<{ n: number }>("SELECT COUNT(*) AS n FROM ci_workflows")
      .one().n;
    const rows = this.sql
      .exec<WorkflowRow>(
        "SELECT * FROM ci_workflows ORDER BY id LIMIT ? OFFSET ?",
        limit,
        offset,
      )
      .toArray();
    return {
      total_count: total,
      workflows: rows.map((w) => workflowShape(this.b, w)),
    };
  }

  getWorkflow(idOrFile: string) {
    const w = this.workflowRow(idOrFile);
    return w !== undefined
      ? workflowShape(this.b, w)
      : err(404, "workflow not found");
  }

  // ---- the runner's side (contract: projects/ci/PLAN.md) ----

  /**
   * Remember a dispatch (so a re-run can repeat it) and return it with its id. It starts
   * `pending`: whoever made it sends it next and reports how that went (dispatchSent /
   * dispatchFailed); if nobody does, the alarm sends it after FIRST_TRY_MS. `runId`: the run it
   * stands for (a placeholder, or the run being re-run), failed if no runner ever takes it.
   */
  newDispatch(d: Omit<Dispatch, "dispatchId">, runId?: number): Dispatch {
    // The repository's variables as they are now (a run, re-run or approval sees them as of its
    // dispatch, as on GitHub): the runner needs them before it registers (matrix, concurrency).
    const { vars: _old, ...rest } = d;
    const vars = this.variableValues();
    const full: Dispatch = {
      ...rest,
      ...(Object.keys(vars).length > 0 ? { vars } : {}),
      dispatchId: crypto.randomUUID(),
    };
    const now = Date.now();
    this.sql.exec(
      "INSERT INTO ci_dispatches (id, body, at, state, tries, next_at, run_id) VALUES (?, ?, ?, 'pending', 0, ?, ?)",
      full.dispatchId,
      JSON.stringify(full),
      now,
      now + FIRST_TRY_MS,
      runId ?? null,
    );
    const max = maxInFlight(this.env);
    return max !== 0 && this.inFlight(now) >= max
      ? { ...full, held: waiting(max) }
      : full;
  }

  /**
   * Dispatches in flight: the runner took them and they have a run not yet completed, or took
   * them lately and no run has registered yet. One indexed count, inside the call being made.
   */
  inFlight(now = Date.now()): number {
    return this.sql
      .exec<{ n: number }>(
        `SELECT count(*) AS n FROM ci_dispatches d WHERE d.state = 'sent' AND (
         EXISTS (SELECT 1 FROM ci_runs r WHERE r.dispatch_id = d.id AND r.status != 'completed')
         OR (COALESCE(d.sent_at, d.at) > ? AND NOT EXISTS (SELECT 1 FROM ci_runs r WHERE r.dispatch_id = d.id)))`,
        now - INFLIGHT_NO_RUN_MS,
      )
      .one().n;
  }

  /** The runner took dispatch `id` (202). Its run's silence counts from now. */
  dispatchSent(id: string, now = Date.now()) {
    this.sql.exec(
      "UPDATE ci_dispatches SET state = 'sent', sent_at = ?, next_at = NULL, error = NULL WHERE id = ? AND state = 'pending'",
      now,
      id,
    );
    this.sql.exec(
      "UPDATE ci_runs SET last_seen = ? WHERE dispatch_id = ? AND status != 'completed'",
      now,
      id,
    );
    return {};
  }

  /** The runner didn't take dispatch `id`: try again later (the alarm), with backoff. */
  async dispatchFailed(id: string, error: string, now = Date.now()) {
    const d = this.sql
      .exec<{ tries: number }>(
        "SELECT tries FROM ci_dispatches WHERE id = ? AND state = 'pending'",
        id,
      )
      .toArray()[0];
    if (d === undefined) return {};
    this.sql.exec(
      "UPDATE ci_dispatches SET tries = ?, next_at = ?, error = ? WHERE id = ?",
      d.tries + 1,
      now + retryDelay(d.tries + 1),
      cutText(error, 500),
      id,
    );
    await this.armWatchdog();
    return {};
  }

  /**
   * A queued run standing for a dispatch of one known workflow, until the runner registers it
   * (it then fills this run in rather than making another), so the run shows at once.
   */
  private placeholderRun(d: Dispatch, now: number): number {
    const path = d.workflow!;
    const name = path
      .split("/")
      .pop()!
      .replace(/\.ya?ml$/, "");
    this.sql.exec(
      "INSERT INTO ci_workflows (path, name, created_at, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(path) DO NOTHING",
      path,
      name,
      now,
      now,
    );
    const wf = this.sql
      .exec<{ id: number }>("SELECT id FROM ci_workflows WHERE path = ?", path)
      .one().id;
    return this.insertRun(wf, d, now);
  }

  /** A new run (attempt 1, queued, no jobs yet) of workflow `wf` for dispatch `d`, with its suite. */
  private insertRun(wf: number, d: Dispatch, now: number): number {
    const n =
      this.sql
        .exec<{ n: number | null }>(
          "SELECT MAX(run_number) AS n FROM ci_runs WHERE workflow_id = ?",
          wf,
        )
        .one().n ?? 0;
    this.sql.exec(
      "INSERT INTO ci_suites (head_sha, head_branch, creator, run_id, created_at, updated_at) VALUES (?, ?, 'github-actions', NULL, ?, ?)",
      d.sha,
      d.ref,
      now,
      now,
    );
    const suite = this.sql
      .exec<{ id: number }>("SELECT last_insert_rowid() AS id")
      .one().id;
    this.sql.exec(
      `INSERT INTO ci_runs (workflow_id, run_number, attempt, dispatch_id, dispatch, event, sha, ref, actor, triggering_actor,
       status, conclusion, suite_id, created_at, updated_at, run_started_at, last_seen, title)
       VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, 'queued', NULL, ?, ?, ?, ?, ?, ?)`,
      wf,
      n + 1,
      d.dispatchId,
      JSON.stringify(d),
      d.event,
      d.sha,
      d.ref,
      d.actor,
      d.actor,
      suite,
      now,
      now,
      now,
      now,
      (d.event === "pull_request"
        ? d.pr?.title
        : d.event === "push" || d.event === "merge_group"
          ? d.headTitle
          : undefined) ?? null,
    );
    const id = this.sql
      .exec<{ id: number }>("SELECT last_insert_rowid() AS id")
      .one().id;
    this.sql.exec("UPDATE ci_suites SET run_id = ? WHERE id = ?", id, suite);
    return id;
  }

  /**
   * Dispatches for events from the `ci` queue, idempotent on the event id: an event seen before
   * gets its first dispatch back (same dispatchId, so the runner's registration dedupes too).
   * New ones are pending and due now: the alarm sends them (≤ DISPATCH_RETRY_BATCH per alarm)
   * and retries them with backoff while no runner is up, like every other dispatch.
   */
  async triggerDispatches(
    items: (
      | { eventId: string; dispatch: Omit<Dispatch, "dispatchId"> }
      | { eventId: string; cancelGroup: string }
    )[],
    now = Date.now(),
  ): Promise<(Dispatch | undefined)[]> {
    const out = this.tx(() =>
      items.map((it) => {
        if ("cancelGroup" in it) {
          this.cancelMergeGroup(it.cancelGroup);
          return undefined;
        }
        const had = this.sql
          .exec<{ body: string }>(
            "SELECT body FROM ci_dispatches WHERE event_id = ?",
            it.eventId,
          )
          .toArray()[0];
        if (had !== undefined) return JSON.parse(had.body) as Dispatch;
        const d = this.newDispatch(it.dispatch);
        this.sql.exec(
          "UPDATE ci_dispatches SET event_id = ?, next_at = ? WHERE id = ?",
          it.eventId,
          now,
          d.dispatchId,
        );
        return d;
      }),
    );
    await this.armWatchdog();
    return out;
  }

  /**
   * A merge group is gone (`merge_group` `destroyed`): as on GitHub, its runs still going are
   * cancelled. A dispatch no runner has taken ends here; one taken but not yet registered is
   * marked, so the runs it registers start cancelled; registered runs are cancelled as through
   * the API (the runner learns from its next callback). Idempotent, so a redelivery is harmless.
   */
  private cancelMergeGroup(ref: string): void {
    const runs = this.sql
      .exec<{ id: number }>(
        "SELECT id FROM ci_runs WHERE event = 'merge_group' AND ref = ? AND status != 'completed'",
        ref,
      )
      .toArray();
    for (const r of runs) this.cancel(r.id);
    this.sql.exec(
      `UPDATE ci_dispatches SET state = 'cancelled', next_at = NULL WHERE state IN ('pending', 'sent')
       AND json_extract(body, '$.event') = 'merge_group' AND json_extract(body, '$.ref') = ?`,
      ref,
    );
  }

  /** The run (or attempt) a dispatch already registered for this workflow, as register answers. */
  private registered(dispatchId: string, workflowPath: string) {
    const r = this.sql
      .exec<{
        id: number;
        run_number: number;
        attempt: number;
        cancel_requested: number;
        conclusion: string | null;
      }>(
        `SELECT r.id, r.run_number, r.attempt, r.cancel_requested, r.conclusion FROM ci_runs r
         JOIN ci_registrations g ON g.run_id = r.id AND g.attempt = r.attempt
         WHERE g.dispatch_id = ? AND g.workflow_path = ?`,
        dispatchId,
        workflowPath,
      )
      .toArray()[0];
    if (r === undefined) return undefined;
    const jobIds: Record<string, number> = {};
    for (const j of this.sql.exec<{ id: number; job_key: string }>(
      "SELECT id, job_key FROM ci_checks WHERE run_id = ? AND attempt = ?",
      r.id,
      r.attempt,
    ))
      jobIds[j.job_key] = j.id;
    // A run waiting for approval starts nothing however often it's registered.
    if (r.conclusion === "action_required")
      return {
        runId: r.id,
        runNumber: r.run_number,
        attempt: r.attempt,
        jobIds: {},
        cancelled: true,
        approval: "required" as const,
      };
    return {
      runId: r.id,
      runNumber: r.run_number,
      attempt: r.attempt,
      jobIds,
      cancelled: r.cancel_requested === 1,
    };
  }

  /** `POST /internal/ci/runs`: register a workflow run (or, with runId, its next attempt). */
  register(a: {
    dispatchId: string;
    workflowPath: string;
    workflowName: string;
    sha: string;
    ref: string;
    event: string;
    actor: string;
    runId?: number | undefined;
    jobs: {
      key: string;
      name: string;
      needs?: string[] | undefined;
      permissions?: Record<string, string> | undefined;
    }[];
    /** The run's `concurrency:` group, evaluated by the runner. */
    concurrency?: { group: string; cancelInProgress: boolean } | undefined;
    /** The head commit's subject (a push run's display_title). */
    title?: string | undefined;
  }) {
    const now = Date.now();
    const keys = new Set(a.jobs.map((j) => j.key));
    if (keys.size !== a.jobs.length) return err(400, "job keys must be unique");
    const out = this.tx(() => {
      // A repeated registration (a re-sent dispatch, a runner retry) gets the same run back.
      const again = this.registered(a.dispatchId, a.workflowPath);
      if (again !== undefined)
        return a.concurrency !== undefined
          ? { ...again, ...registeredAgain(this, again.runId, now) }
          : again;
      this.dispatchSent(a.dispatchId, now);
      let r: RunRow;
      let carry = new Map<string, CheckRow>();
      if (a.runId !== undefined) {
        const prev = this.runRow(a.runId);
        if (prev === undefined) return err(404, "workflow run not found");
        const rerun =
          prev.status === "queued"
            ? this.sql
                .exec<{ j: string | null }>(
                  "SELECT rerun_jobs AS j FROM ci_runs WHERE id = ?",
                  prev.id,
                )
                .one().j
            : null;
        const prevJobs = this.jobsOf(prev.id, prev.attempt);
        if (rerun !== null && rerun !== "null") {
          // Re-run of some jobs: they and everything that needs them run; the rest carry over.
          const run = new Set(JSON.parse(rerun) as string[]);
          for (let grew = true; grew;) {
            grew = false;
            for (const j of a.jobs)
              if (!run.has(j.key) && (j.needs ?? []).some((n) => run.has(n))) {
                run.add(j.key);
                grew = true;
              }
          }
          for (const p of prevJobs)
            if (
              p.job_key !== null &&
              keys.has(p.job_key) &&
              !run.has(p.job_key)
            )
              carry.set(p.job_key, p);
        }
        // An approved run (only its approval stand-in so far) runs in the same attempt, as on GitHub.
        const approved =
          prevJobs.length > 0 &&
          prevJobs.every((j) => j.job_key === APPROVAL_JOB);
        if (approved)
          this.sql.exec(
            "DELETE FROM ci_checks WHERE run_id = ? AND attempt = ? AND job_key = ?",
            prev.id,
            prev.attempt,
            APPROVAL_JOB,
          );
        this.sql.exec(
          `UPDATE ci_runs SET attempt = attempt + ?, dispatch_id = ?, status = 'queued', conclusion = NULL, cancel_requested = 0,
           rerun_jobs = NULL, updated_at = ?, run_started_at = ?, last_seen = ? WHERE id = ?`,
          approved ? 0 : 1,
          a.dispatchId,
          now,
          now,
          now,
          prev.id,
        );
        r = this.runRow(prev.id)!;
      } else {
        this.who({ login: a.actor, type: this.typeOf(a.actor) });
        this.sql.exec(
          "INSERT INTO ci_workflows (path, name, created_at, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(path) DO UPDATE SET name = excluded.name, updated_at = excluded.updated_at",
          a.workflowPath,
          a.workflowName,
          now,
          now,
        );
        const wf = this.sql
          .exec<{ id: number }>(
            "SELECT id FROM ci_workflows WHERE path = ?",
            a.workflowPath,
          )
          .one().id;
        // The placeholder this dispatch made (a workflow_dispatch), still without jobs: fill it in.
        const placeholder = this.sql
          .exec<{ id: number }>(
            "SELECT r.id FROM ci_runs r WHERE r.dispatch_id = ? AND r.workflow_id = ? AND r.attempt = 1 AND NOT EXISTS (SELECT 1 FROM ci_checks c WHERE c.run_id = r.id)",
            a.dispatchId,
            wf,
          )
          .toArray()[0];
        let id: number;
        if (placeholder !== undefined) {
          id = placeholder.id;
          this.sql.exec(
            "UPDATE ci_runs SET updated_at = ?, run_started_at = ?, last_seen = ? WHERE id = ?",
            now,
            now,
            now,
            id,
          );
        } else {
          const d = this.sql
            .exec<{ body: string }>(
              "SELECT body FROM ci_dispatches WHERE id = ?",
              a.dispatchId,
            )
            .toArray()[0]?.body;
          const dispatch: Dispatch =
            d !== undefined
              ? (JSON.parse(d) as Dispatch)
              : {
                  dispatchId: a.dispatchId,
                  repo: this.repo,
                  event: a.event,
                  sha: a.sha,
                  ref: a.ref,
                  actor: a.actor,
                };
          id = this.insertRun(
            wf,
            {
              ...dispatch,
              event: a.event,
              sha: a.sha,
              ref: a.ref,
              actor: a.actor,
              ...(a.title !== undefined ? { headTitle: a.title } : {}),
            },
            now,
          );
        }
        r = this.runRow(id)!;
      }
      // A fork's run whose author can't write here waits for a writer's approval: no jobs, no
      // secrets, nothing started; one stand-in check shows it on the PR and on Actions.
      if (a.runId === undefined && this.holdsFork(r.id))
        return this.hold(r, a.dispatchId, a.workflowPath, now);
      const jobIds: Record<string, number> = {};
      for (const j of a.jobs) {
        const c = carry.get(j.key);
        if (c !== undefined) {
          this.sql.exec(
            `INSERT INTO ci_checks (kind, run_id, attempt, job_key, needs, suite_id, head_sha, head_branch, name, status, conclusion, steps,
             started_at, completed_at, created_at, updated_at, creator, log_job, log_parts, log_stored, archived_at)
             VALUES ('job', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'github-actions', ?, ?, ?, ?)`,
            r.id,
            r.attempt,
            j.key,
            JSON.stringify(j.needs ?? []),
            r.suite_id,
            r.sha,
            r.ref,
            j.name,
            c.status,
            c.conclusion,
            c.steps,
            c.started_at,
            c.completed_at,
            now,
            now,
            c.log_job ?? c.id,
            c.log_parts,
            c.log_stored,
            c.archived_at,
          );
        } else {
          this.sql.exec(
            `INSERT INTO ci_checks (kind, run_id, attempt, job_key, needs, suite_id, head_sha, head_branch, name, status, steps, created_at, updated_at, creator)
             VALUES ('job', ?, ?, ?, ?, ?, ?, ?, ?, 'queued', '[]', ?, ?, 'github-actions')`,
            r.id,
            r.attempt,
            j.key,
            JSON.stringify(j.needs ?? []),
            r.suite_id,
            r.sha,
            r.ref,
            j.name,
            now,
            now,
          );
        }
        const jobId = this.sql
          .exec<{ id: number }>("SELECT last_insert_rowid() AS id")
          .one().id;
        jobIds[j.key] = jobId;
        this.sql.exec(
          "UPDATE ci_checks SET perms = ? WHERE id = ?",
          JSON.stringify(capPerms(j.permissions ?? DEFAULT_JOB_PERMS)),
          jobId,
        );
        if (c === undefined)
          emit(
            this.sql,
            {
              type: "workflow_job",
              action: "queued",
              actor: this.actorOf(r),
              payload: { workflow_job: job(this.b, this.checkRow(jobId)!) },
            },
            now,
          );
      }
      this.sql.exec(
        "INSERT OR REPLACE INTO ci_registrations (dispatch_id, workflow_path, run_id, attempt) VALUES (?, ?, ?, ?)",
        a.dispatchId,
        a.workflowPath,
        r.id,
        r.attempt,
      );
      emit(
        this.sql,
        {
          type: "workflow_run",
          action: "requested",
          actor: this.actorOf(r),
          payload: this.runPayload(r),
        },
        now,
      );
      this.settle(r.id, now);
      // Its dispatch was cancelled while a runner had it (a merge group destroyed meanwhile):
      // the run ends here, its jobs cancelled before they start, and the runner runs nothing.
      if (
        this.sql
          .exec(
            "SELECT 1 FROM ci_dispatches WHERE id = ? AND state = 'cancelled'",
            a.dispatchId,
          )
          .toArray().length > 0
      ) {
        this.cancelQueued(r.id, undefined, undefined, now);
        return {
          runId: r.id,
          runNumber: r.run_number,
          attempt: r.attempt,
          jobIds,
          cancelled: true,
        };
      }
      const held =
        a.concurrency !== undefined
          ? acquireForRun(this, r.id, a.concurrency, now)
          : undefined;
      return {
        runId: r.id,
        runNumber: r.run_number,
        attempt: r.attempt,
        jobIds,
        cancelled: false,
        ...(held !== undefined
          ? { concurrency: held.state, cancelRuns: held.cancelRuns }
          : {}),
      };
    });
    if (isErr(out)) return out;
    // A pull request from a fork runs code its author controls: no secrets (as on GitHub).
    // Variables aren't secret: every run gets them, a fork's too (as on GitHub), unmasked.
    return {
      ...out,
      // As stored: ciOpRaw opens them (at-rest.ts), outside the transaction.
      secrets: this.fromFork(out.runId) ? {} : this.storedSecrets(),
    };
  }

  /**
   * Does run `runId` wait for approval? As GitHub's default: a pull request from a fork whose
   * author can't write here. Decided live, when the run registers, by can.ts's roleOf over this
   * Repo DO's own policy (policyFor: owner, direct grants), inside the call already being made:
   * no extra subrequest. collab's author_association is as of the PR's opening and display-only
   * (lead), so it doesn't decide. The DO doesn't see org membership or team membership (the
   * Account DO has them), so a writer only through an org or team waits too: safe, asks more often.
   */
  holdsFork(runId: number): boolean {
    const d = this.sql
      .exec<{ d: string }>(
        "SELECT dispatch AS d FROM ci_runs WHERE id = ?",
        runId,
      )
      .toArray()[0]?.d;
    const pr = d !== undefined ? (JSON.parse(d) as Dispatch).pr : undefined;
    if (pr?.fork !== true) return false;
    return !this.writesHere(pr.author, pr.number);
  }

  /**
   * Can `login` write here, by what this Repo DO knows (can.ts roleOf over policyFor)? An agent
   * author is capped by its chain as can() caps it (V2): its ancestors' rows here, and no org or
   * team membership for them (chainOrgs {}), so an ancestor who writes only through an org or a
   * team caps it to none and the run is held: conservative, as this is a trust decision. A pull
   * request opened before chains were kept has no author_chain and reads uncapped (not backfilled).
   */
  private writesHere(login: string | undefined, pull: number): boolean {
    if (login === undefined) return false;
    let p: ReturnType<typeof policyFor>;
    let chain: ChainLink[] = [];
    try {
      const c = this.sql
        .exec<{ c: string | null }>(
          "SELECT author_chain AS c FROM reviews WHERE id = ?",
          pull,
        )
        .toArray()[0]?.c;
      chain =
        c !== undefined && c !== null ? (JSON.parse(c) as ChainLink[]) : [];
    } catch {
      // no review tables (unit tests that register runs directly): no chain known
    }
    try {
      p = policyFor(
        this.sql,
        login,
        chain.map((l) => l.login),
      );
    } catch {
      return false; // no access tables (unit tests that register runs directly)
    }
    if (p === null) return false;
    const subject: Subject = {
      // Matched by login and chain here: the policy's rows name logins.
      id: null,
      login,
      type: chain.length > 0 ? "Bot" : "User",
      siteAdmin: false,
      owner: null,
      orgs: {},
      token: null,
      chain,
    };
    const role = roleOf(subject, {
      ...p,
      baseRole: null,
      ...(chain.length > 0 ? { chainOrgs: {} } : {}),
    });
    return role === "write" || role === "maintain" || role === "admin";
  }

  /** Register run `r` as waiting for approval: its stand-in check, events, and a reply that starts nothing. */
  private hold(
    r: RunRow,
    dispatchId: string,
    workflowPath: string,
    now: number,
  ) {
    const pr = (
      JSON.parse(
        this.sql
          .exec<{ d: string }>(
            "SELECT dispatch AS d FROM ci_runs WHERE id = ?",
            r.id,
          )
          .one().d,
      ) as Dispatch
    ).pr!;
    const who = pr.author !== undefined ? `@${pr.author}` : "its author";
    this.sql.exec(
      `INSERT INTO ci_checks (kind, run_id, attempt, job_key, needs, suite_id, head_sha, head_branch, name, status, conclusion, steps,
       started_at, completed_at, created_at, updated_at, creator, output)
       VALUES ('job', ?, ?, ?, '[]', ?, ?, ?, 'Approval required', 'completed', 'action_required', '[]', ?, ?, ?, ?, 'github-actions', ?)`,
      r.id,
      r.attempt,
      APPROVAL_JOB,
      r.suite_id,
      r.sha,
      r.ref,
      now,
      now,
      now,
      now,
      JSON.stringify({
        title: "This run is from a fork and hasn't started",
        summary: `Pull request #${pr.number} comes from a fork, and ${who} can't write to this repository, so its workflows run once someone with write access approves them: Approve on this run's page or the pull request, or POST /repos/{owner}/{repo}/actions/runs/${r.id}/approve.`,
        text: null,
      }),
    );
    this.sql.exec(
      "INSERT OR REPLACE INTO ci_registrations (dispatch_id, workflow_path, run_id, attempt) VALUES (?, ?, ?, ?)",
      dispatchId,
      workflowPath,
      r.id,
      r.attempt,
    );
    emit(
      this.sql,
      {
        type: "workflow_run",
        action: "requested",
        actor: this.actorOf(r),
        payload: this.runPayload(r),
      },
      now,
    );
    // Delegation (repo/decisions.ts): the approval is a run_approval decision, asked of an admin or writer.
    askRunApproval(
      this.sql,
      { id: r.id, workflow: r.workflow_path },
      { number: pr.number, author: pr.author ?? null },
      now,
    );
    this.settle(r.id, now);
    return {
      runId: r.id,
      runNumber: r.run_number,
      attempt: r.attempt,
      jobIds: {},
      cancelled: true,
      approval: "required" as const,
    };
  }

  /**
   * `POST actions/runs/{id}/approve`: a run waiting for approval (holdsFork) runs. The route has
   * checked the approver can write; the approval is kept on the run (approved_by) and in the
   * events (workflow_run "approved"). Returns the dispatch to send.
   */
  approve(id: number, actor: Who) {
    const now = Date.now();
    return this.tx(() => {
      const r = this.runRow(id);
      if (r === undefined) return err(404, "workflow run not found");
      const jobs = this.jobsOf(id, r.attempt);
      if (
        r.conclusion !== "action_required" ||
        jobs.length === 0 ||
        !jobs.every((j) => j.job_key === APPROVAL_JOB)
      )
        return err(403, "This workflow run has no pending approval");
      const prev = JSON.parse(
        this.sql
          .exec<{ d: string }>(
            "SELECT dispatch AS d FROM ci_runs WHERE id = ?",
            id,
          )
          .one().d,
      ) as Dispatch;
      // The author rule (canDecide's), then the run's approval decision is settled by the approver.
      const refused = approveRun(
        this.sql,
        id,
        prev.pr?.number ?? null,
        actor,
        now,
      );
      if (refused !== null) return err(403, refused);
      this.who(actor);
      const d = this.newDispatch(
        { ...prev, workflow: r.workflow_path, rerun: { runId: id } },
        id,
      );
      this.sql.exec(
        "UPDATE ci_runs SET status = 'queued', conclusion = NULL, approved_by = ?, approved_at = ?, updated_at = ?, last_seen = ?, dispatch_id = ? WHERE id = ?",
        actor.login,
        now,
        now,
        now,
        d.dispatchId,
        id,
      );
      this.sql.exec(
        "UPDATE ci_suites SET updated_at = ? WHERE id = ?",
        now,
        r.suite_id,
      );
      headChecksChanged(this.sql, r.sha);
      const nr = this.runRow(id)!;
      emit(
        this.sql,
        {
          type: "workflow_run",
          action: "approved",
          actor,
          payload: this.runPayload(nr),
        },
        now,
      );
      return { dispatch: d };
    });
  }

  /** Did run `runId` come from a pull request whose head is in another repository? */
  fromFork(runId: number): boolean {
    const d = this.sql
      .exec<{ d: string }>(
        "SELECT dispatch AS d FROM ci_runs WHERE id = ?",
        runId,
      )
      .toArray()[0]?.d;
    return d !== undefined && (JSON.parse(d) as Dispatch).pr?.fork === true;
  }

  /**
   * A finished run that failed tells whoever started it (even though they are the actor) and,
   * for a pull request, its author: platform's notifications, reason ci_activity.
   */
  private failedNotify(r: RunRow): NotifySpec | undefined {
    if (
      r.status !== "completed" ||
      (r.conclusion !== "failure" && r.conclusion !== "timed_out")
    )
      return undefined;
    const branch =
      r.event === "pull_request"
        ? r.ref.replace(/^refs\/pull\/(\d+)\/head$/, "#$1")
        : r.ref.replace(/^refs\/(heads|tags)\//, "");
    const who = new Set([r.triggering_actor]);
    const pr = /^refs\/pull\/(\d+)\/head$/.exec(r.ref);
    if (pr !== null) {
      try {
        // The PR's author, from collab's table in this same Repo DO (reviews.id is the PR number).
        const a = this.sql
          .exec<{ a: string }>(
            "SELECT author AS a FROM reviews WHERE id = ?",
            Number(pr[1]),
          )
          .toArray()[0]?.a;
        if (a !== undefined) who.add(a);
      } catch {
        // no pull requests here
      }
    }
    return {
      subject: {
        type: "CheckSuite",
        title: `${r.workflow_name} #${r.run_number} ${r.conclusion === "timed_out" ? "timed out" : "failed"} on ${branch}`,
        url: run(this.b, r).html_url,
      },
      participants: [...who]
        .filter((l) => l !== "" && l !== "github-actions")
        .map((login) => ({
          login,
          reason: "ci_activity" as const,
          self: true,
        })),
    };
  }

  private actorOf(r: RunRow): Who {
    return {
      login: r.triggering_actor,
      type: r.triggering_actor_type,
    };
  }
  private runPayload(r: RunRow) {
    const wf = this.sql
      .exec<WorkflowRow>(
        "SELECT * FROM ci_workflows WHERE id = ?",
        r.workflow_id,
      )
      .one();
    return {
      workflow_run: run(this.b, r),
      workflow: workflowShape(this.b, wf),
    };
  }

  /** Recompute a run's status and conclusion from its current attempt's jobs; emit changes. */
  private settle(runId: number, now: number): void {
    const r = this.runRow(runId)!;
    // Every job change ends here: the pull requests at this sha recompute their checks (collab).
    headChecksChanged(this.sql, r.sha);
    const jobs = this.sql
      .exec<{ status: string; conclusion: string | null; carried: number }>(
        "SELECT status, conclusion, log_job IS NOT NULL AS carried FROM ci_checks WHERE run_id = ? AND attempt = ?",
        runId,
        r.attempt,
      )
      .toArray();
    let status: string;
    let conclusion: string | null = null;
    if (jobs.every((j) => j.status === "completed")) {
      status = "completed";
      const cs = new Set(jobs.map((j) => j.conclusion));
      conclusion = cs.has("action_required")
        ? "action_required"
        : cs.has("failure")
          ? "failure"
          : cs.has("timed_out")
            ? "timed_out"
            : cs.has("cancelled")
              ? "cancelled"
              : jobs.length > 0 && jobs.every((j) => j.conclusion === "skipped")
                ? "skipped"
                : "success";
      // Jobs carried over from the previous attempt don't make a re-run "in progress".
    } else
      status = jobs.some((j) => j.carried === 0 && j.status !== "queued")
        ? "in_progress"
        : "queued";
    if (status === r.status && conclusion === r.conclusion) return;
    this.sql.exec(
      "UPDATE ci_runs SET status = ?, conclusion = ?, updated_at = ? WHERE id = ?",
      status,
      conclusion,
      now,
      runId,
    );
    this.sql.exec(
      "UPDATE ci_suites SET updated_at = ? WHERE id = ?",
      now,
      r.suite_id,
    );
    const nr = this.runRow(runId)!;
    if (status !== r.status && status !== "queued") {
      const notify = this.failedNotify(nr);
      emit(
        this.sql,
        {
          type: "workflow_run",
          action: status,
          actor: this.actorOf(nr),
          payload: this.runPayload(nr),
          ...(notify !== undefined ? { notify } : {}),
        },
        now,
      );
      if (status === "completed")
        emit(
          this.sql,
          {
            type: "check_suite",
            action: "completed",
            actor: this.actorOf(nr),
            payload: {
              check_suite: checkSuite(this.b, this.suiteRow(nr.suite_id)!),
            },
          },
          now,
        );
    }
    // Plans: the run's CI minutes, sent to the owner after this operation (plans-ci.ts).
    if (status === "completed" && status !== r.status)
      PlansCi.recordRun(
        this.sql,
        this.env,
        this.key,
        { runId, attempt: nr.attempt },
        now,
      );
  }

  /**
   * The owner's plan refused dispatch `id` (CI minutes used up, src/plans): it is
   * never sent. Its run, if it has one, ends failed with a job saying why; a push's dispatch with
   * no run yet gets a commit status saying so instead, so the refusal shows on the commit.
   */
  dispatchRefused(
    id: string,
    message: string,
    now = Date.now(),
    title = "Not started: CI minutes used up",
    context = "githost/ci-minutes",
  ) {
    const d = this.sql
      .exec<{ body: string; run_id: number | null }>(
        "SELECT body, run_id FROM ci_dispatches WHERE id = ? AND state = 'pending'",
        id,
      )
      .toArray()[0];
    if (d === undefined) return { refused: false };
    // The owner is past its CI minutes, or the runner refused the dispatch for good. Never silent:
    // the run (or, with no run yet, the commit) gets a failed check run whose text says why and what to do.
    this.tx(() => {
      this.sql.exec(
        "UPDATE ci_dispatches SET state = 'failed', next_at = NULL, error = ? WHERE id = ?",
        cutText(message, 500),
        id,
      );
      const r = d.run_id === null ? undefined : this.runRow(d.run_id);
      if (r !== undefined && r.status !== "completed" && r.dispatch_id === id) {
        this.endUnstarted(r, "failure", { title, summary: message }, now);
      }
    });
    if (d.run_id === null) {
      const sha = (JSON.parse(d.body) as Dispatch).sha;
      this.createCheck(
        {
          name: context,
          head_sha: sha,
          status: "completed",
          conclusion: "failure",
          started_at: now,
          completed_at: now,
          details_url: undefined,
          external_id: undefined,
          output: JSON.stringify({ title, summary: message }),
        },
        { login: "github-actions", type: "Bot" },
      );
    }
    return { refused: true };
  }

  /** `POST /internal/ci/jobs/<repo>/<id>`: a job's status and steps. → {cancel} */
  jobUpdate(
    id: number,
    u: {
      status: string;
      conclusion?: string | undefined;
      startedAt?: string | undefined;
      completedAt?: string | undefined;
      steps?: unknown[] | undefined;
      annotations?: unknown[] | undefined;
      annotationsDropped?: number | undefined;
    },
  ) {
    const now = Date.now();
    return this.tx(() => {
      const j = this.checkRow(id);
      if (j === undefined || j.kind !== "job") return err(404, "job not found");
      const r = this.runRow(j.run_id!)!;
      this.sql.exec("UPDATE ci_runs SET last_seen = ? WHERE id = ?", now, r.id);
      // A runner still working on a superseded attempt is told to stop; nothing it says lands.
      if (j.attempt !== r.attempt) return { cancel: true };
      // A finished job stays finished (carried-over jobs, late or repeated reports).
      if (j.status === "completed")
        return { cancel: r.cancel_requested === 1 || jobCancelled(this, id) };
      const started =
        u.startedAt !== undefined
          ? Date.parse(u.startedAt)
          : u.status !== "queued"
            ? (j.started_at ?? now)
            : null;
      const completed =
        u.status === "completed"
          ? u.completedAt !== undefined
            ? Date.parse(u.completedAt)
            : now
          : null;
      this.sql.exec(
        "UPDATE ci_checks SET status = ?, conclusion = ?, steps = ?, started_at = COALESCE(?, started_at), completed_at = ?, updated_at = ? WHERE id = ?",
        u.status,
        u.status === "completed" ? (u.conclusion ?? "failure") : null,
        JSON.stringify(u.steps ?? []),
        Number.isFinite(started) ? started : null,
        Number.isFinite(completed)
          ? completed
          : u.status === "completed"
            ? now
            : null,
        now,
        id,
      );
      // The job's ::error/::warning/::notice since its last report (masked by the runner).
      const ann = runnerAnnotations(u.annotations);
      // The runner's count, taken as a number (a malformed one counts none).
      const dropped = Number(u.annotationsDropped);
      appendAnnotations(
        this.sql,
        id,
        ann.list,
        ann.bad + (Number.isNaN(dropped) ? 0 : dropped),
      );
      if (u.status !== j.status) {
        const nj = this.checkRow(id)!;
        emit(
          this.sql,
          {
            type: "workflow_job",
            action: u.status,
            actor: this.actorOf(r),
            payload: { workflow_job: job(this.b, nj) },
          },
          now,
        );
        if (u.status === "completed")
          emit(
            this.sql,
            {
              type: "check_run",
              action: "completed",
              actor: this.actorOf(r),
              payload: { check_run: checkRun(this.b, nj) },
            },
            now,
          );
      }
      this.settle(r.id, now);
      const cancel = r.cancel_requested === 1 || jobCancelled(this, id);
      // A running job gets its GITHUB_TOKEN in the reply (ciOp signs it: signing is async).
      const key = this.sql
        .exec<{ v: string }>("SELECT v FROM meta WHERE k = 'key'")
        .toArray()[0]?.v;
      if (cancel || u.status !== "in_progress" || key === undefined)
        return { cancel };
      let perms = capPerms(
        JSON.parse(
          this.sql
            .exec<{ p: string | null }>(
              "SELECT perms AS p FROM ci_checks WHERE id = ?",
              id,
            )
            .one().p ?? "null",
        ) ?? DEFAULT_JOB_PERMS,
      );
      // A pull request from a fork gets a read-only token, whatever the workflow asks (as on GitHub).
      if (this.fromFork(r.id))
        perms = Object.fromEntries(
          Object.keys(perms).map((k) => [k, "read"]),
        ) as typeof perms;
      return {
        cancel,
        mint: {
          r: key,
          repo: this.repo,
          run: r.id,
          job: id,
          att: r.attempt,
          perms,
          exp: now + MAX_JOB_TOKEN_MS,
        },
      };
    });
  }

  /** A live log part (`seq`) or the whole log (`seq` null) was stored for job `id`. → {cancel} */
  logStored(id: number, seq: number | undefined) {
    const now = Date.now();
    const j = this.checkRow(id);
    if (j === undefined || j.kind !== "job") return err(404, "job not found");
    const r = this.runRow(j.run_id!)!;
    if (j.attempt !== r.attempt || j.log_job !== null)
      return { cancel: true, store: false, key: this.key };
    if (seq === undefined)
      this.sql.exec(
        "UPDATE ci_checks SET log_stored = 1, updated_at = ? WHERE id = ?",
        now,
        id,
      );
    else
      this.sql.exec(
        "UPDATE ci_checks SET log_parts = MAX(log_parts, ?) WHERE id = ?",
        seq + 1,
        id,
      );
    this.sql.exec("UPDATE ci_runs SET last_seen = ? WHERE id = ?", now, r.id);
    return {
      cancel: r.cancel_requested === 1 || jobCancelled(this, id),
      store: true,
      key: this.key,
    };
  }

  /** May the runner store log part `seq` (or the whole log)? Same answer as logStored, no write. */
  logAllowed(id: number) {
    const j = this.checkRow(id);
    if (j === undefined || j.kind !== "job") return err(404, "job not found");
    const r = this.runRow(j.run_id!)!;
    return {
      ok: j.attempt === r.attempt && j.log_job === null,
      cancel: r.cancel_requested === 1 || jobCancelled(this, id),
      key: this.key,
    };
  }

  // ---- the API's side ----

  /** `POST actions/workflows/{id}/dispatches`: resolve the ref, remember the dispatch. */
  workflowDispatch(a: {
    workflow: string;
    ref: string;
    inputs: JsonObject;
    actor: Who;
  }) {
    const w = this.workflowRow(a.workflow);
    const path =
      w?.path ??
      (/^\d+$/.test(a.workflow)
        ? undefined
        : a.workflow.includes("/")
          ? a.workflow
          : `.github/workflows/${a.workflow}`);
    if (path === undefined || !/^\.github\/workflows\/[^/]+\.ya?ml$/.test(path))
      return err(404, "workflow not found");
    const r = this.resolve(a.ref);
    if (r === undefined || /^[0-9a-f]{40}$/.test(a.ref))
      return err(422, `No ref found for: ${a.ref}`);
    this.who(a.actor);
    // The run shows (queued) at once, whether or not a runner is up yet.
    return this.tx(() => {
      const now = Date.now();
      const d = this.newDispatch({
        repo: this.repo,
        event: "workflow_dispatch",
        sha: r.sha,
        ref: r.ref,
        actor: a.actor.login,
        inputs: a.inputs,
        workflow: path,
      });
      const runId = this.placeholderRun(d, now);
      this.sql.exec(
        "UPDATE ci_dispatches SET run_id = ? WHERE id = ?",
        runId,
        d.dispatchId,
      );
      return d;
    });
  }

  /** `POST actions/runs/{id}/rerun[-failed-jobs]`: mark the run queued; return the dispatch. */
  rerun(id: number, failedOnly: boolean, actor: Who) {
    const now = Date.now();
    return this.tx(() => {
      const r = this.runRow(id);
      if (r === undefined) return err(404, "workflow run not found");
      if (r.status !== "completed")
        return err(
          403,
          "This workflow run is not completed; cancel it or wait for it to finish",
        );
      // Approval is its own step (approve), so who let a fork's code run is always on record.
      if (r.conclusion === "action_required")
        return err(403, "This workflow run has not been approved yet");
      let jobs: string[] | undefined;
      if (failedOnly) {
        jobs = this.jobsOf(id, r.attempt)
          .filter(
            (j) =>
              j.conclusion === "failure" ||
              j.conclusion === "cancelled" ||
              j.conclusion === "timed_out",
          )
          .map((j) => j.job_key!);
        if (jobs.length === 0)
          return err(403, "This workflow run has no failed jobs");
      }
      this.who(actor);
      const prev = JSON.parse(
        this.sql
          .exec<{ d: string }>(
            "SELECT dispatch AS d FROM ci_runs WHERE id = ?",
            id,
          )
          .one().d,
      ) as Dispatch;
      const d = this.newDispatch(
        {
          ...prev,
          workflow: r.workflow_path,
          rerun: { runId: id, ...(jobs !== undefined ? { jobs } : {}) },
        },
        id,
      );
      this.sql.exec(
        "UPDATE ci_runs SET status = 'queued', conclusion = NULL, rerun_jobs = ?, triggering_actor = ?, cancel_requested = 0, updated_at = ?, last_seen = ?, dispatch_id = ? WHERE id = ?",
        JSON.stringify(jobs ?? null),
        actor.login,
        now,
        now,
        d.dispatchId,
        id,
      );
      return {
        dispatch: d,
        before: { status: r.status, conclusion: r.conclusion },
      };
    });
  }

  /** `POST actions/runs/{id}/cancel`: the runner learns from its next callback reply. */
  cancel(id: number) {
    const r = this.runRow(id);
    if (r === undefined) return err(404, "workflow run not found");
    if (r.status === "completed")
      return err(409, "Cannot cancel a workflow run that is completed.");
    const now = Date.now();
    // Not taken by a runner yet: nothing to stop; the run ends here.
    if (r.dispatch_state === "pending")
      return this.tx(() => {
        this.sql.exec(
          "UPDATE ci_dispatches SET state = 'cancelled', next_at = NULL WHERE id = ?",
          r.dispatch_id,
        );
        this.endUnstarted(r, "cancelled", undefined, now);
        return { dispatchId: r.dispatch_id, runId: id, pending: true };
      });
    this.sql.exec(
      "UPDATE ci_runs SET cancel_requested = 1, updated_at = ? WHERE id = ?",
      now,
      id,
    );
    return { dispatchId: r.dispatch_id, runId: id, pending: false };
  }

  /**
   * End what a `concurrency:` group kept waiting: job `jobId` (or, without one, every unfinished
   * job of the run's current attempt) ends cancelled before it started, saying `why`.
   */
  cancelQueued(
    runId: number,
    jobId: number | undefined,
    why: { title: string; summary: string } | undefined,
    now: number,
  ): void {
    const r = this.runRow(runId);
    if (r === undefined || r.status === "completed") return;
    const jobs = this.jobsOf(runId, r.attempt).filter(
      (j) =>
        j.status !== "completed" && (jobId === undefined || j.id === jobId),
    );
    for (const j of jobs) {
      this.sql.exec(
        "UPDATE ci_checks SET status = 'completed', conclusion = 'cancelled', completed_at = ?, updated_at = ?, output = COALESCE(?, output) WHERE id = ?",
        now,
        now,
        why !== undefined ? JSON.stringify({ ...why, text: null }) : null,
        j.id,
      );
      const nj = this.checkRow(j.id)!;
      emit(
        this.sql,
        {
          type: "workflow_job",
          action: "completed",
          actor: this.actorOf(r),
          payload: { workflow_job: job(this.b, nj) },
        },
        now,
      );
      emit(
        this.sql,
        {
          type: "check_run",
          action: "completed",
          actor: this.actorOf(r),
          payload: { check_run: checkRun(this.b, nj) },
        },
        now,
      );
    }
    this.settle(runId, now);
  }

  /**
   * After a restore (repo/export.ts): no run in flight survives one. The export leaves out
   * `ci_dispatches`, so a restore never starts a run (a run can deploy or publish, and a backup
   * restored days later, or beside the original, mustn't do that unbidden); and no runner reports
   * to this copy. So every run and job that was queued or in progress ends `cancelled` now, saying
   * why, as on GitHub: re-running it starts it afresh. Their concurrency places go with them.
   * Without this, they'd sit queued until the watchdog ended them as failures. Returns how many runs.
   */
  restored(now: number): number {
    const why = {
      title: "Cancelled by a restore",
      summary:
        "This run was queued or in progress when the repository was exported. A restore doesn't start runs: re-run it to run it again.",
    };
    const runs = this.sql
      .exec<{ id: number }>(
        "SELECT id FROM ci_runs WHERE status != 'completed' ORDER BY id",
      )
      .toArray();
    for (const { id } of runs) {
      const r = this.runRow(id)!;
      const jobs = this.jobsOf(id, r.attempt);
      const live = jobs.filter((j) => j.status !== "completed");
      for (const j of live) {
        this.sql.exec(
          "UPDATE ci_checks SET status = 'completed', conclusion = 'cancelled', completed_at = ?, updated_at = ?, steps = ?, output = ? WHERE id = ?",
          now,
          now,
          closeSteps(j.steps, "cancelled", new Date(now).toISOString()),
          JSON.stringify({ ...why, text: null }),
          j.id,
        );
        const nj = this.checkRow(j.id)!;
        emit(
          this.sql,
          {
            type: "workflow_job",
            action: "completed",
            actor: this.actorOf(r),
            payload: { workflow_job: job(this.b, nj) },
          },
          now,
        );
        emit(
          this.sql,
          {
            type: "check_run",
            action: "completed",
            actor: this.actorOf(r),
            payload: { check_run: checkRun(this.b, nj) },
          },
          now,
        );
      }
      if (live.length > 0) this.settle(id, now);
      // No job yet (queued before any runner took it), or a re-run that never registered.
      else
        this.endUnstarted(
          r,
          "cancelled",
          jobs.length > 0 ? undefined : why,
          now,
        );
    }
    sweepConcurrency(this);
    return runs.length;
  }

  /**
   * End a run whose dispatch no runner took. A re-run goes back to how its last attempt ended;
   * a new run ends `conclusion`, with a "(runner)" job saying why when there's a `why`.
   */
  private endUnstarted(
    r: RunRow,
    conclusion: "cancelled" | "failure",
    why: { title: string; summary: string } | undefined,
    now: number,
  ): void {
    const jobs = this.jobsOf(r.id, r.attempt);
    if (jobs.length > 0) {
      this.sql.exec(
        "UPDATE ci_runs SET rerun_jobs = NULL, cancel_requested = 0 WHERE id = ?",
        r.id,
      );
      this.settle(r.id, now);
      return;
    }
    if (why !== undefined) {
      this.sql.exec(
        `INSERT INTO ci_checks (kind, run_id, attempt, job_key, needs, suite_id, head_sha, head_branch, name, status, conclusion, steps,
         started_at, completed_at, created_at, updated_at, creator, output)
         VALUES ('job', ?, ?, '(runner)', '[]', ?, ?, ?, '(runner)', 'completed', ?, '[]', ?, ?, ?, ?, 'github-actions', ?)`,
        r.id,
        r.attempt,
        r.suite_id,
        r.sha,
        r.ref,
        conclusion,
        now,
        now,
        now,
        now,
        JSON.stringify({ ...why, text: null }),
      );
      this.settle(r.id, now);
      return;
    }
    this.sql.exec(
      "UPDATE ci_runs SET status = 'completed', conclusion = ?, updated_at = ? WHERE id = ?",
      conclusion,
      now,
      r.id,
    );
    this.sql.exec(
      "UPDATE ci_suites SET updated_at = ? WHERE id = ?",
      now,
      r.suite_id,
    );
    const nr = this.runRow(r.id)!;
    const notify = this.failedNotify(nr);
    emit(
      this.sql,
      {
        type: "workflow_run",
        action: "completed",
        actor: this.actorOf(nr),
        payload: this.runPayload(nr),
        ...(notify !== undefined ? { notify } : {}),
      },
      now,
    );
  }

  /**
   * The alarm's resend: up to DISPATCH_RETRY_BATCH pending dispatches that are due, one runner
   * call each. Taken → sent; refused → tried again later (backoff); past DISPATCH_HORIZON_MS
   * → failed, and its run with it.
   */
  async retryDispatches(
    send: (d: Dispatch) => Promise<string | undefined | Refusal>,
    now = Date.now(),
  ): Promise<number> {
    const due = this.sql
      .exec<{
        id: string;
        body: string;
        at: number;
        tries: number;
        run_id: number | null;
        error: string | null;
      }>(
        "SELECT id, body, at, tries, run_id, error FROM ci_dispatches WHERE state = 'pending' AND next_at <= ? ORDER BY next_at LIMIT ?",
        now,
        DISPATCH_RETRY_BATCH,
      )
      .toArray();
    // Room under the repository's limit on dispatches in flight; past it, due ones wait (not a try).
    const max = maxInFlight(this.env);
    let room = max !== 0 ? max - this.inFlight(now) : Number.POSITIVE_INFINITY;
    for (const d of due) {
      if (now - d.at > DISPATCH_HORIZON_MS) {
        this.tx(() => {
          this.sql.exec(
            "UPDATE ci_dispatches SET state = 'failed', next_at = NULL WHERE id = ?",
            d.id,
          );
          const r = d.run_id === null ? undefined : this.runRow(d.run_id);
          if (
            r !== undefined &&
            r.status !== "completed" &&
            r.dispatch_id === d.id
          ) {
            const hours = Math.round(DISPATCH_HORIZON_MS / 3600_000);
            this.endUnstarted(
              r,
              "failure",
              {
                title: "No runner took this run",
                summary: `For ${hours} hours githost tried to hand this run to a runner (${d.tries} ${d.tries === 1 ? "try" : "tries"}) and none took it${(d.error ?? "") !== "" ? `; the last answer: ${d.error}` : ""}. Re-run it once a runner is up.`,
              },
              now,
            );
          }
        });
        continue;
      }
      if (room <= 0) {
        this.sql.exec(
          "UPDATE ci_dispatches SET next_at = ?, error = ? WHERE id = ? AND state = 'pending'",
          now + retryDelay(1),
          waiting(max),
          d.id,
        );
        continue;
      }
      const error = await send(JSON.parse(d.body) as Dispatch);
      if (error !== undefined && typeof error === "object")
        this.dispatchRefused(
          d.id,
          error.refused,
          Date.now(),
          error.title,
          error.context,
        );
      else if (error === undefined) {
        this.dispatchSent(d.id, Date.now());
        room--;
      } else
        this.sql.exec(
          "UPDATE ci_dispatches SET tries = tries + 1, next_at = ?, error = ? WHERE id = ? AND state = 'pending'",
          Date.now() + retryDelay(d.tries + 1),
          cutText(error, 500),
          d.id,
        );
    }
    return due.length;
  }

  // ---- secrets (write-only: values leave only in the runner's /runs reply) ----
  // Stored encrypted (at-rest.ts): these methods see only the stored form; ciOpRaw seals and opens.

  private storedSecrets(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const s of this.sql.exec<{ name: string; value: string }>(
      "SELECT name, value FROM ci_secrets ORDER BY name LIMIT ?",
      MAX_SECRETS,
    ))
      out[s.name] = s.value;
    return out;
  }
  listSecrets(limit: number, offset: number) {
    const total = this.sql
      .exec<{ n: number }>("SELECT COUNT(*) AS n FROM ci_secrets")
      .one().n;
    const rows = this.sql
      .exec<{ name: string; created_at: number; updated_at: number }>(
        "SELECT name, created_at, updated_at FROM ci_secrets ORDER BY name LIMIT ? OFFSET ?",
        limit,
        offset,
      )
      .toArray();
    return { total_count: total, secrets: rows.map(secretShape) };
  }
  getSecret(name: string) {
    const s = this.sql
      .exec<{ name: string; created_at: number; updated_at: number }>(
        "SELECT name, created_at, updated_at FROM ci_secrets WHERE name = ?",
        name,
      )
      .toArray()[0];
    return s !== undefined ? secretShape(s) : err(404, "secret not found");
  }
  /**
   * The repository's sealed-box key (GitHub's `actions/secrets/public-key`): its id, public key, and
   * private key as stored (encrypted, at-rest.ts); undefined before the first use.
   */
  keyPair(): { id: string; pk: string; skStored: string } | undefined {
    const id = this.meta("secrets_key_id");
    const pk = this.meta("secrets_pk");
    const sk = this.meta("secrets_sk");
    return id !== undefined && pk !== undefined && sk !== undefined
      ? { id, pk, skStored: sk }
      : undefined;
  }

  /**
   * Keep a new key pair (the private key already sealed), unless another was kept meanwhile:
   * when there was none, or it is still `replacing` (one whose private key doesn't open here).
   */
  setKeyPair(
    pk: string,
    skStored: string,
    replacing?: string,
  ): { key_id: string; key: string } {
    return this.tx(() => {
      const had = this.keyPair();
      if (had !== undefined && had.skStored !== replacing)
        return { key_id: had.id, key: had.pk };
      const id = String(
        crypto
          .getRandomValues(new Uint32Array(2))
          .reduce((a, x) => a * 2 ** 32 + x, 0) % 1e16,
      ).padStart(16, "1");
      this.setMeta("secrets_pk", pk);
      this.setMeta("secrets_sk", skStored);
      this.setMeta("secrets_key_id", id);
      return { key_id: id, key: pk };
    });
  }

  /** Store the private key sealed again (another key, or plain before), if it's still `from`. */
  resealKey(from: string, to: string): void {
    this.sql.exec(
      "UPDATE ci_meta SET v = ? WHERE k = 'secrets_sk' AND v = ?",
      to,
      from,
    );
  }

  /** Open a value sealed to this repository's public key with its private key `sk`; a CiError if it wasn't. */
  openSealed(
    encrypted: string,
    keyId: string,
    pair: { id: string; pk: string },
    sk: Uint8Array,
  ): string | CiError {
    if (keyId !== pair.id)
      return err(
        422,
        "key_id is not this repository's current public key; fetch actions/secrets/public-key",
      );
    const c = unb64(encrypted);
    const pk = unb64(pair.pk);
    const m =
      c !== undefined && pk !== undefined ? sealOpen(c, pk, sk) : undefined;
    if (m === undefined)
      return err(
        422,
        "encrypted_value is not a sealed box for this repository's public key",
      );
    try {
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(
        m,
      );
    } catch {
      return err(422, "the decrypted secret is not UTF-8");
    }
  }

  /** A secret's value checked before it is sealed; a CiError if it can't be one. */
  checkSecret(value: string): CiError | undefined {
    return new TextEncoder().encode(value).length > MAX_SECRET_BYTES
      ? err(422, `a secret is at most ${MAX_SECRET_BYTES} bytes`)
      : undefined;
  }

  /** Keep `stored` (the value sealed, at-rest.ts) as secret `name`. */
  putSecret(name: string, stored: string) {
    const now = Date.now();
    return this.tx(() => {
      const had =
        this.sql.exec("SELECT 1 FROM ci_secrets WHERE name = ?", name).toArray()
          .length > 0;
      if (
        !had &&
        this.sql
          .exec<{ n: number }>("SELECT COUNT(*) AS n FROM ci_secrets")
          .one().n >= MAX_SECRETS
      )
        return err(422, `at most ${MAX_SECRETS} secrets per repository`);
      this.sql.exec(
        "INSERT INTO ci_secrets (name, value, created_at, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        name,
        stored,
        now,
        now,
      );
      return { created: !had };
    });
  }
  /** Store a secret sealed again (another key, or plain before), if it's still `from`. */
  resealSecret(name: string, from: string, to: string): void {
    this.sql.exec(
      "UPDATE ci_secrets SET value = ? WHERE name = ? AND value = ?",
      to,
      name,
      from,
    );
  }
  deleteSecret(name: string) {
    return {
      deleted:
        this.sql.exec("DELETE FROM ci_secrets WHERE name = ?", name)
          .rowsWritten > 0,
    };
  }

  // ---- configuration variables (actions/variables: readable, not masked) ----

  private variableValues(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const v of this.sql.exec<{ name: string; value: string }>(
      "SELECT name, value FROM ci_variables ORDER BY name LIMIT ?",
      MAX_VARIABLES,
    ))
      out[v.name] = v.value;
    return out;
  }
  listVariables(limit: number, offset: number) {
    const total = this.sql
      .exec<{ n: number }>("SELECT COUNT(*) AS n FROM ci_variables")
      .one().n;
    const rows = this.sql
      .exec<VariableRow>(
        "SELECT * FROM ci_variables ORDER BY name LIMIT ? OFFSET ?",
        limit,
        offset,
      )
      .toArray();
    return { total_count: total, variables: rows.map(variableShape) };
  }
  getVariable(name: string) {
    const v = this.sql
      .exec<VariableRow>("SELECT * FROM ci_variables WHERE name = ?", name)
      .toArray()[0];
    return v !== undefined ? variableShape(v) : err(404, "variable not found");
  }
  /** Create (`create`: 409 if it exists), or update and maybe rename `name` (404 if it doesn't). */
  putVariable(
    name: string,
    value: string | undefined,
    a: { create: boolean; rename?: string | undefined },
  ) {
    const now = Date.now();
    return this.tx(() => {
      const had = this.sql
        .exec<VariableRow>("SELECT * FROM ci_variables WHERE name = ?", name)
        .toArray()[0];
      if (a.create && had !== undefined)
        return err(409, "Already exists - Variable already exists");
      if (!a.create && had === undefined) return err(404, "variable not found");
      const to = a.rename ?? name;
      if (
        to !== name &&
        this.sql.exec("SELECT 1 FROM ci_variables WHERE name = ?", to).toArray()
          .length > 0
      )
        return err(409, `Already exists - Variable ${to} already exists`);
      const v = value ?? had!.value;
      const used =
        this.sql
          .exec<{ n: number | null }>(
            "SELECT SUM(LENGTH(CAST(value AS BLOB))) AS n FROM ci_variables WHERE name != ?",
            name,
          )
          .one().n ?? 0;
      if (used + new TextEncoder().encode(v).length > MAX_VARIABLES_TOTAL)
        return err(
          422,
          `a repository's variables are at most ${MAX_VARIABLES_TOTAL} bytes in all`,
        );
      if (
        had === undefined &&
        this.sql
          .exec<{ n: number }>("SELECT COUNT(*) AS n FROM ci_variables")
          .one().n >= MAX_VARIABLES
      )
        return err(422, `at most ${MAX_VARIABLES} variables per repository`);
      if (had !== undefined)
        this.sql.exec(
          "UPDATE ci_variables SET name = ?, value = ?, updated_at = ? WHERE name = ?",
          to,
          v,
          now,
          name,
        );
      else
        this.sql.exec(
          "INSERT INTO ci_variables (name, value, created_at, updated_at) VALUES (?, ?, ?, ?)",
          name,
          v,
          now,
          now,
        );
      return { created: had === undefined };
    });
  }
  deleteVariable(name: string) {
    return {
      deleted:
        this.sql.exec("DELETE FROM ci_variables WHERE name = ?", name)
          .rowsWritten > 0,
    };
  }

  // ---- commit statuses ----

  createStatus(
    sha: string,
    s: {
      state: string;
      target_url: string | null;
      description: string | null;
      context: string;
    },
    by: Who,
  ) {
    const now = Date.now();
    return this.tx(() => {
      if (
        this.sql
          .exec<{ n: number }>(
            "SELECT COUNT(*) AS n FROM ci_statuses WHERE sha = ?",
            sha,
          )
          .one().n >= MAX_STATUSES_PER_SHA
      )
        return err(
          422,
          `This SHA and context has reached the maximum number of statuses (${MAX_STATUSES_PER_SHA}).`,
        );
      this.who(by);
      this.sql.exec(
        "INSERT INTO ci_statuses (sha, context, state, description, target_url, creator, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        sha,
        s.context,
        s.state,
        s.description,
        s.target_url,
        by.login,
        now,
      );
      const id = this.sql
        .exec<{ id: number }>("SELECT last_insert_rowid() AS id")
        .one().id;
      const out = statusShape(this.b, this.statusRow(id)!);
      emit(
        this.sql,
        {
          type: "status",
          action: null,
          actor: by,
          payload: { sha, ...out, name: this.repo },
        },
        now,
      );
      headChecksChanged(this.sql, sha);
      return out;
    });
  }
  private statusRow(id: number): StatusRow | undefined {
    return this.sql
      .exec<StatusRow>(
        `SELECT s.*, s.created_at AS updated_at, COALESCE(a.type, 'Bot') AS creator_type, a.owner AS creator_owner, a.owner_type AS creator_owner_type FROM ci_statuses s LEFT JOIN ci_actors a ON a.login = s.creator WHERE s.id = ?`,
        id,
      )
      .toArray()[0];
  }
  listStatuses(ref: string, limit: number, offset: number) {
    const r = this.resolve(ref);
    if (r === undefined) return err(404, `No commit found for SHA: ${ref}`);
    const rows = this.sql
      .exec<StatusRow>(
        `SELECT s.*, s.created_at AS updated_at, COALESCE(a.type, 'Bot') AS creator_type, a.owner AS creator_owner, a.owner_type AS creator_owner_type FROM ci_statuses s LEFT JOIN ci_actors a ON a.login = s.creator
         WHERE s.sha = ? ORDER BY s.id DESC LIMIT ? OFFSET ?`,
        r.sha,
        limit,
        offset,
      )
      .toArray();
    const total = this.sql
      .exec<{ n: number }>(
        "SELECT COUNT(*) AS n FROM ci_statuses WHERE sha = ?",
        r.sha,
      )
      .one().n;
    return {
      total_count: total,
      statuses: rows.map((s) => statusShape(this.b, s)),
    };
  }
  combinedStatus(ref: string, limit: number, offset: number) {
    const r = this.resolve(ref);
    if (r === undefined) return err(404, `No commit found for SHA: ${ref}`);
    const latest = `${STATUS_SELECT} WHERE s.sha = ? AND ${LATEST_STATUS}`;
    const states = this.sql
      .exec<{ state: string }>(`SELECT state FROM (${latest})`, r.sha)
      .toArray()
      .map((x) => x.state);
    const rows = this.sql
      .exec<StatusRow>(
        `${latest} ORDER BY s.context LIMIT ? OFFSET ?`,
        r.sha,
        limit,
        offset,
      )
      .toArray();
    const state = states.some((s) => s === "failure" || s === "error")
      ? "failure"
      : states.length === 0 || states.some((s) => s === "pending")
        ? "pending"
        : "success";
    return {
      state,
      statuses: rows.map((s) => statusShape(this.b, s)),
      sha: r.sha,
      total_count: states.length,
      repository: repoObject(this.b),
      commit_url: `${this.b.api}/commits/${r.sha}`,
      url: `${this.b.api}/commits/${r.sha}/status`,
    };
  }

  /**
   * Ours: a commit's checks rolled up, GraphQL's StatusCheckRollup (api/graphql): counts by state
   * over every latest check run (as `checksForRef` with `latest` lists them) and every context's
   * latest status, whatever their number, and `limit` of its contexts from `offset`: the check
   * runs newest first, then the statuses by context. The counts are grouped in SQL, so what's
   * read doesn't grow with the commit's checks.
   */
  rollup(ref: string, limit: number, offset: number) {
    const r = this.resolve(ref);
    if (r === undefined) return err(404, `No commit found for SHA: ${ref}`);
    const checkCounts = this.sql
      .exec<{ status: string; conclusion: string | null; count: number }>(
        `SELECT c.status, c.conclusion, COUNT(*) AS count FROM ci_checks c WHERE c.head_sha = ? AND ${LATEST_CHECK} GROUP BY c.status, c.conclusion`,
        r.sha,
      )
      .toArray();
    const statusCounts = this.sql
      .exec<{ state: string; count: number }>(
        `SELECT s.state, COUNT(*) AS count FROM ci_statuses s WHERE s.sha = ? AND ${LATEST_STATUS} GROUP BY s.state`,
        r.sha,
      )
      .toArray();
    const checkTotal = checkCounts.reduce((n, c) => n + c.count, 0);
    const statusTotal = statusCounts.reduce((n, c) => n + c.count, 0);
    const runs =
      offset < checkTotal
        ? this.checksWhere(
            "c.head_sha = ?",
            [r.sha],
            { latest: true },
            limit,
            offset,
          ).check_runs
        : [];
    const rest = limit - runs.length;
    const statuses =
      rest > 0 && offset + runs.length < checkTotal + statusTotal
        ? this.sql
            .exec<StatusRow>(
              `${STATUS_SELECT} WHERE s.sha = ? AND ${LATEST_STATUS} ORDER BY s.context LIMIT ? OFFSET ?`,
              r.sha,
              rest,
              Math.max(0, offset - checkTotal),
            )
            .toArray()
            .map((s) => statusShape(this.b, s))
        : [];
    return {
      sha: r.sha,
      check_runs_total: checkTotal,
      statuses_total: statusTotal,
      check_counts: checkCounts,
      status_counts: statusCounts,
      offset,
      check_runs: runs,
      statuses,
    };
  }

  /**
   * Ours: the rolled-up state of each of up to 100 commits (their latest check run per name,
   * current attempts only, and latest status per context), for lists of commits. Commits with
   * neither are left out.
   */
  commitStates(shas: string[]) {
    const out: Record<
      string,
      {
        state: "success" | "failure" | "pending" | "neutral";
        total: number;
        failing: number;
        pending: number;
      }
    > = {};
    if (shas.length === 0) return { states: out };
    // Rolled up in SQL, one row a commit and kind: a commit holds up to MAX_CHECKS_PER_SHA check
    // runs and MAX_STATUSES_PER_SHA statuses, so the rows themselves never leave the database.
    const marks = shas.map(() => "?").join(",");
    const BAD = "('failure', 'timed_out', 'action_required', 'cancelled')";
    type Tally = {
      sha: string;
      total: number;
      ok: number;
      failing: number;
      pending: number;
    };
    const checks = this.sql
      .exec<Tally>(
        `SELECT c.head_sha AS sha, count(*) AS total,
           sum(c.status = 'completed' AND c.conclusion = 'success') AS ok,
           sum(c.status = 'completed' AND c.conclusion IN ${BAD}) AS failing,
           sum(c.status != 'completed') AS pending
         FROM ci_checks c WHERE c.head_sha IN (${marks})
         AND c.id = (SELECT MAX(id) FROM ci_checks d WHERE d.head_sha = c.head_sha AND d.name = c.name
           AND (d.kind = 'check' OR d.attempt = (SELECT attempt FROM ci_runs WHERE id = d.run_id)))
         GROUP BY c.head_sha`,
        ...shas,
      )
      .toArray();
    const statuses = this.sql
      .exec<Tally>(
        `SELECT s.sha, count(*) AS total,
           sum(s.state = 'success') AS ok,
           sum(s.state NOT IN ('success', 'pending')) AS failing,
           sum(s.state = 'pending') AS pending
         FROM ci_statuses s WHERE s.sha IN (${marks})
         AND s.id = (SELECT MAX(id) FROM ci_statuses t WHERE t.sha = s.sha AND t.context = s.context)
         GROUP BY s.sha`,
        ...shas,
      )
      .toArray();
    for (const t of [...checks, ...statuses]) {
      const o = (out[t.sha] ??= {
        state: "neutral",
        total: 0,
        failing: 0,
        pending: 0,
      });
      o.total += t.total;
      o.failing += t.failing;
      o.pending += t.pending;
      if (t.ok > 0) o.state = "success";
    }
    for (const o of Object.values(out))
      if (o.failing > 0) o.state = "failure";
      else if (o.pending > 0) o.state = "pending";
    return { states: out };
  }

  // ---- check runs and suites ----

  private suiteRow(id: number): SuiteRow | undefined {
    const s = this.sql
      .exec<{
        id: number;
        head_sha: string;
        head_branch: string | null;
        creator: string;
        run_id: number | null;
        created_at: number;
        updated_at: number;
      }>("SELECT * FROM ci_suites WHERE id = ?", id)
      .toArray()[0];
    return s !== undefined ? this.suiteOut(s) : undefined;
  }
  private suiteOut(s: {
    id: number;
    head_sha: string;
    head_branch: string | null;
    creator: string;
    run_id: number | null;
    created_at: number;
    updated_at: number;
  }): SuiteRow {
    let status: string;
    let conclusion: string | null;
    let checks: number;
    if (s.run_id !== null) {
      const r = this.runRow(s.run_id)!;
      status = r.status;
      conclusion = r.conclusion;
      checks = this.sql
        .exec<{ n: number }>(
          "SELECT COUNT(*) AS n FROM ci_checks WHERE run_id = ? AND attempt = ?",
          r.id,
          r.attempt,
        )
        .one().n;
    } else {
      const rows = this.sql
        .exec<{ status: string; conclusion: string | null }>(
          "SELECT status, conclusion FROM ci_checks c WHERE suite_id = ? AND id = (SELECT MAX(id) FROM ci_checks d WHERE d.suite_id = c.suite_id AND d.name = c.name)",
          s.id,
        )
        .toArray();
      checks = rows.length;
      status = rows.every((x) => x.status === "completed")
        ? "completed"
        : rows.some((x) => x.status !== "queued")
          ? "in_progress"
          : "queued";
      const cs = new Set(rows.map((x) => x.conclusion));
      conclusion =
        status !== "completed"
          ? null
          : ([
              "action_required",
              "failure",
              "timed_out",
              "cancelled",
              "stale",
            ].find((c) => cs.has(c)) ??
            (cs.has("success")
              ? "success"
              : cs.has("neutral")
                ? "neutral"
                : "skipped"));
    }
    const type = s.run_id === null ? this.typeOf(s.creator) : "Bot";
    return { ...s, creator_type: type, status, conclusion, checks };
  }

  createCheck(
    c: {
      name: string;
      head_sha: string;
      status: string;
      conclusion: string | undefined;
      started_at: number | undefined;
      completed_at: number | undefined;
      details_url: string | undefined;
      external_id: string | undefined;
      output: string | undefined;
    },
    by: Who,
    annotations: Annotation[] = [],
  ) {
    const now = Date.now();
    return this.tx(() => {
      if (
        this.sql
          .exec<{ n: number }>(
            "SELECT COUNT(*) AS n FROM ci_checks WHERE head_sha = ? AND kind = 'check'",
            c.head_sha,
          )
          .one().n >= MAX_CHECKS_PER_SHA
      )
        return err(422, `at most ${MAX_CHECKS_PER_SHA} check runs per commit`);
      this.who(by);
      let suite = this.sql
        .exec<{ id: number }>(
          "SELECT id FROM ci_suites WHERE head_sha = ? AND creator = ? AND run_id IS NULL",
          c.head_sha,
          by.login,
        )
        .toArray()[0]?.id;
      if (suite === undefined) {
        this.sql.exec(
          "INSERT INTO ci_suites (head_sha, head_branch, creator, run_id, created_at, updated_at) VALUES (?, NULL, ?, NULL, ?, ?)",
          c.head_sha,
          by.login,
          now,
          now,
        );
        suite = this.sql
          .exec<{ id: number }>("SELECT last_insert_rowid() AS id")
          .one().id;
      } else
        this.sql.exec(
          "UPDATE ci_suites SET updated_at = ? WHERE id = ?",
          now,
          suite,
        );
      this.sql.exec(
        `INSERT INTO ci_checks (kind, suite_id, head_sha, name, status, conclusion, started_at, completed_at, created_at, updated_at, creator, details_url, external_id, output)
         VALUES ('check', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        suite,
        c.head_sha,
        c.name,
        c.status,
        c.conclusion ?? null,
        c.started_at ?? now,
        c.completed_at ?? null,
        now,
        now,
        by.login,
        c.details_url ?? null,
        c.external_id ?? null,
        c.output ?? null,
      );
      const id = this.sql
        .exec<{ id: number }>("SELECT last_insert_rowid() AS id")
        .one().id;
      appendAnnotations(this.sql, id, annotations);
      const out = checkRun(this.b, this.checkRow(id)!);
      emit(
        this.sql,
        {
          type: "check_run",
          action: "created",
          actor: by,
          payload: { check_run: out },
        },
        now,
      );
      if (c.status === "completed")
        emit(
          this.sql,
          {
            type: "check_run",
            action: "completed",
            actor: by,
            payload: { check_run: out },
          },
          now,
        );
      headChecksChanged(this.sql, c.head_sha);
      return out;
    });
  }

  updateCheck(
    id: number,
    p: {
      name?: string | undefined;
      status?: string | undefined;
      conclusion?: string | undefined;
      started_at?: number | undefined;
      completed_at?: number | undefined;
      /** null clears the column; undefined leaves it as it is. */
      details_url?: string | null | undefined;
      external_id?: string | null | undefined;
      output?: string | undefined;
    },
    by: Who,
    annotations: Annotation[] = [],
  ) {
    const now = Date.now();
    return this.tx(() => {
      const c = this.checkRow(id);
      if (c === undefined) return err(404, "check run not found");
      if (c.kind === "job")
        return err(
          403,
          "check runs of workflow jobs are updated by their runner; re-run or cancel the workflow run instead",
        );
      const status =
        p.conclusion !== undefined ? "completed" : (p.status ?? c.status);
      const conclusion =
        status === "completed" ? (p.conclusion ?? c.conclusion) : null;
      if (status === "completed" && conclusion === null)
        return err(422, "conclusion is required when status is completed");
      const completed =
        status === "completed"
          ? (p.completed_at ?? c.completed_at ?? now)
          : null;
      this.sql.exec(
        `UPDATE ci_checks SET name = ?, status = ?, conclusion = ?, started_at = ?, completed_at = ?, details_url = ?, external_id = ?, output = ?, updated_at = ? WHERE id = ?`,
        p.name ?? c.name,
        status,
        conclusion,
        p.started_at ?? c.started_at,
        completed,
        p.details_url !== undefined ? p.details_url : c.details_url,
        p.external_id !== undefined ? p.external_id : c.external_id,
        p.output ?? c.output,
        now,
        id,
      );
      // New output past 90 days replaces the archived one; the archive pass moves it again.
      if (p.output !== undefined && c.archived_at !== null)
        this.sql.exec(
          "UPDATE ci_checks SET archived_at = NULL WHERE id = ?",
          id,
        );
      appendAnnotations(this.sql, id, annotations);
      this.sql.exec(
        "UPDATE ci_suites SET updated_at = ? WHERE id = ?",
        now,
        c.suite_id,
      );
      const out = checkRun(this.b, this.checkRow(id)!);
      if (status === "completed" && c.status !== "completed")
        emit(
          this.sql,
          {
            type: "check_run",
            action: "completed",
            actor: by,
            payload: { check_run: out },
          },
          now,
        );
      headChecksChanged(this.sql, c.head_sha);
      return out;
    });
  }

  getCheck(id: number) {
    const c = this.checkRow(id);
    return c !== undefined
      ? checkRun(this.b, c)
      : err(404, "check run not found");
  }

  /** Check runs for a ref: `filter=latest` (default) is the newest per name, as on GitHub. */
  checksForRef(
    ref: string,
    f: {
      check_name?: string | undefined;
      status?: string | undefined;
      latest: boolean;
      app_id?: string | undefined;
      byState?: boolean | undefined;
    },
    limit: number,
    offset: number,
  ) {
    const r = this.resolve(ref);
    if (r === undefined) return err(404, `No commit found for SHA: ${ref}`);
    return this.checksWhere("c.head_sha = ?", [r.sha], f, limit, offset);
  }
  checksForSuite(
    suite: number,
    f: {
      check_name?: string | undefined;
      status?: string | undefined;
      latest: boolean;
    },
    limit: number,
    offset: number,
  ) {
    if (this.suiteRow(suite) === undefined)
      return err(404, "check suite not found");
    return this.checksWhere("c.suite_id = ?", [suite], f, limit, offset);
  }
  private checksWhere(
    cond: string,
    args: unknown[],
    f: {
      check_name?: string | undefined;
      status?: string | undefined;
      latest: boolean;
      byState?: boolean | undefined;
    },
    limit: number,
    offset: number,
  ) {
    const where = [cond];
    const a = [...args];
    if (f.check_name !== undefined) {
      where.push("c.name = ?");
      a.push(f.check_name);
    }
    if (f.status !== undefined) {
      where.push("c.status = ?");
      a.push(f.status);
    }
    if (f.latest) where.push(LATEST_CHECK);
    const w = where.join(" AND ");
    const total = this.sql
      .exec<{ n: number }>(
        `SELECT COUNT(*) AS n FROM ci_checks c WHERE ${w}`,
        ...a,
      )
      .one().n;
    const rows = this.sql
      .exec<CheckRow>(
        `${CHECK_SELECT} WHERE ${w} ORDER BY ${f.byState === true ? `${CHECK_STATE_RANK}, c.name, ` : ""}c.id DESC LIMIT ? OFFSET ?`,
        ...a,
        limit,
        offset,
      )
      .toArray();
    return {
      total_count: total,
      check_runs: rows.map((c) => checkRun(this.b, c)),
    };
  }

  suitesForRef(ref: string, limit: number, offset: number) {
    const r = this.resolve(ref);
    if (r === undefined) return err(404, `No commit found for SHA: ${ref}`);
    const total = this.sql
      .exec<{ n: number }>(
        "SELECT COUNT(*) AS n FROM ci_suites WHERE head_sha = ?",
        r.sha,
      )
      .one().n;
    const rows = this.sql
      .exec<{
        id: number;
        head_sha: string;
        head_branch: string | null;
        creator: string;
        run_id: number | null;
        created_at: number;
        updated_at: number;
      }>(
        "SELECT * FROM ci_suites WHERE head_sha = ? ORDER BY id DESC LIMIT ? OFFSET ?",
        r.sha,
        limit,
        offset,
      )
      .toArray();
    return {
      total_count: total,
      check_suites: rows.map((s) => checkSuite(this.b, this.suiteOut(s))),
    };
  }
  getSuite(id: number) {
    const s = this.suiteRow(id);
    return s !== undefined
      ? checkSuite(this.b, s)
      : err(404, "check suite not found");
  }

  /**
   * Events since `after` (ours, until platform's outbox carries them), kept 90 days
   * (ci/events.ts). A cursor older than that gets 410: what it missed is gone.
   */
  events(after: number, limit: number) {
    if (after > 0 && after < ciEventsPrunedThrough(this.sql))
      return err(
        410,
        "CI events past 90 days have expired, including some after this cursor. Read the current state (GET actions/runs), then start again without after.",
      );
    return this.sql
      .exec<{
        seq: number;
        type: string;
        action: string | null;
        actor: string;
        at: number;
        payload: string;
      }>(
        "SELECT * FROM ci_events WHERE seq > ? ORDER BY seq LIMIT ?",
        after,
        limit,
      )
      .toArray()
      .map((e) => ({
        seq: e.seq,
        type: e.type,
        action: e.action,
        actor: JSON.parse(e.actor) as Json,
        at: new Date(e.at).toISOString(),
        payload: JSON.parse(e.payload) as Json,
      }));
  }

  // ---- watchdog ----

  /** When the watchdog next needs to look (a live run, an artifact expiring), or undefined. */
  nextWatch(): number | undefined {
    const t = this.sql
      .exec<{ t: number | null }>(
        `SELECT MIN(last_seen) AS t FROM ci_runs WHERE status != 'completed' AND ${TAKEN}`,
      )
      .one().t;
    const p = this.sql
      .exec<{ t: number | null }>(
        "SELECT MIN(next_at) AS t FROM ci_dispatches WHERE state = 'pending'",
      )
      .one().t;
    const times = [
      t === null ? undefined : t + STALL_MS,
      p ?? undefined,
      nextExpiry(this),
    ].filter((x) => x !== undefined);
    return times.length > 0 ? Math.min(...times) : undefined;
  }

  async armWatchdog(): Promise<void> {
    const due = this.nextWatch();
    if (due === undefined) return;
    await alarmBy(this.storage, due);
  }

  /** Fail runs whose runner went quiet: their unfinished jobs end as failed (or cancelled). */
  async watchdog(now = Date.now()): Promise<number> {
    const stale = this.sql
      .exec<{ id: number }>(
        `SELECT id FROM ci_runs WHERE status != 'completed' AND last_seen <= ? AND ${TAKEN} ORDER BY last_seen LIMIT ?`,
        now - STALL_MS,
        WATCHDOG_BATCH,
      )
      .toArray();
    for (const { id } of stale) {
      this.tx(() => {
        const r = this.runRow(id)!;
        const conclusion = r.cancel_requested === 1 ? "cancelled" : "failure";
        const live = this.jobsOf(id, r.attempt).filter(
          (j) => j.status !== "completed",
        );
        for (const j of live) {
          this.sql.exec(
            "UPDATE ci_checks SET status = 'completed', conclusion = ?, completed_at = ?, updated_at = ?, steps = ?, output = ? WHERE id = ?",
            conclusion,
            now,
            now,
            closeSteps(j.steps, conclusion, new Date(now).toISOString()),
            JSON.stringify({
              title: "Runner stopped reporting",
              summary: `No word from the runner for ${STALL_MS / 60_000} minutes; githost ended this job.`,
            }),
            j.id,
          );
          const nj = this.checkRow(j.id)!;
          emit(
            this.sql,
            {
              type: "workflow_job",
              action: "completed",
              actor: this.actorOf(r),
              payload: { workflow_job: job(this.b, nj) },
            },
            now,
          );
          emit(
            this.sql,
            {
              type: "check_run",
              action: "completed",
              actor: this.actorOf(r),
              payload: { check_run: checkRun(this.b, nj) },
            },
            now,
          );
        }
        if (live.length === 0 && r.status !== "completed") {
          // Queued for a re-run that never registered: end it as it ended before.
          const prev = this.sql
            .exec<{ c: string | null }>(
              "SELECT conclusion AS c FROM ci_checks WHERE run_id = ? AND attempt = ? LIMIT 1",
              id,
              r.attempt,
            )
            .toArray();
          this.sql.exec(
            "UPDATE ci_runs SET status = 'completed', conclusion = ?, rerun_jobs = NULL, updated_at = ? WHERE id = ?",
            prev.length > 0 ? "failure" : conclusion,
            now,
            id,
          );
        }
        this.settle(id, now);
      });
    }
    this.sql.exec(
      "DELETE FROM ci_dispatches WHERE id IN (SELECT id FROM ci_dispatches WHERE at < ? AND state != 'pending' LIMIT 500)",
      now - DISPATCH_KEEP_MS,
    );
    this.sql.exec(
      "DELETE FROM ci_registrations WHERE dispatch_id IN (SELECT g.dispatch_id FROM ci_registrations g LEFT JOIN ci_dispatches d ON d.id = g.dispatch_id WHERE d.id IS NULL LIMIT 500)",
    );
    sweepConcurrency(this);
    // A failed R2 delete must not leave the alarm unset: log it and look again in a minute.
    const moreExpired = await expireArtifacts(this, now).catch((e) => {
      console.error(`ci: artifact expiry: ${(e as Error).message}`);
      return "retry" as const;
    });
    if (moreExpired === "retry") await alarmBy(this.storage, now + 60_000);
    else if (stale.length === WATCHDOG_BATCH || moreExpired)
      await alarmBy(this.storage, now + 1000);
    else await this.armWatchdog();
    return stale.length;
  }
}

const workflowShape = (b: Base, w: WorkflowRow) => workflow(b, w);

const secretShape = (s: {
  name: string;
  created_at: number;
  updated_at: number;
}) => ({
  name: s.name,
  created_at: new Date(s.created_at).toISOString().replace(/\.\d{3}Z$/, "Z"),
  updated_at: new Date(s.updated_at).toISOString().replace(/\.\d{3}Z$/, "Z"),
});

/** Where a required check's answer came from: a check run (a job's, githost's runner; or one posted through the API) or a commit status. */
export type CheckSource = {
  type: "check_run" | "status";
  id: number;
  app_id: number | null;
  login: string;
  run_id: number | null;
  url: string | null;
};

/** One required context at a sha: the source it wants, its state, what satisfied it, and a report that didn't count. */
export type RequiredCheck = {
  context: string;
  /** 15368: githost's runner only (a workflow job's check run); null: any source. */
  app_id: number | null;
  state: "success" | "pending" | "failure" | "missing" | "reported";
  satisfied_by: CheckSource | null;
  /** The rule wants githost's runner and no job ran this context: the newest report of it, which doesn't count. */
  reported_by: CheckSource | null;
};

const PASSING = ["success", "neutral", "skipped"];

type ReqCheck = {
  id: number;
  kind: string;
  status: string;
  conclusion: string | null;
  creator: string;
  run_id: number | null;
  details_url: string | null;
};
type ReqStatus = {
  id: number;
  state: string;
  creator: string;
  target_url: string | null;
};
const fromCheck = (c: ReqCheck): CheckSource => ({
  type: "check_run",
  id: c.id,
  app_id: c.kind === "job" ? RUNNER_APP_ID : null,
  login: c.creator,
  run_id: c.run_id,
  url: c.kind === "job" ? null : c.details_url,
});
const fromStatus = (s: ReqStatus): CheckSource => ({
  type: "status",
  id: s.id,
  app_id: null,
  login: s.creator,
  run_id: null,
  url: s.target_url,
});

/**
 * Required checks for branch protection (collab), inside the Repo DO, no subrequests: for each
 * context, the newest check run of that name on `sha` (any suite) passes when it completed as
 * success, neutral or skipped; else the newest commit status of that context passes when it is
 * `success`. A context with neither is missing (pending); one whose newest says otherwise and
 * is finished is failing.
 *
 * A context in `runner` (its rule's app_id is 15368) counts only a workflow job's check run, the
 * witnessed kind githost's runner made: check runs posted through the API and statuses are
 * ignored, and a context with only such a report is `reported` (not missing: someone said it,
 * and it doesn't count). At most three indexed reads per context.
 */
export function requiredChecksState(
  sql: SqlStorage,
  sha: string,
  contexts: string[],
  runner: ReadonlySet<string> = new Set(),
): {
  state: "success" | "pending" | "failure";
  missing: string[];
  failing: string[];
  pending: string[];
  reported: string[];
  checks: RequiredCheck[];
} {
  ensureSchema(sql);
  const missing: string[] = [];
  const failing: string[] = [];
  const pending: string[] = [];
  const reported: string[] = [];
  const checks: RequiredCheck[] = [];
  const cols =
    "c.id, c.kind, c.status, c.conclusion, c.creator, c.run_id, c.details_url";
  const current =
    "c.attempt = (SELECT attempt FROM ci_runs WHERE id = c.run_id)";
  for (const ctx of contexts) {
    const wantsRunner = runner.has(ctx);
    const newestStatus = () =>
      sql
        .exec<ReqStatus>(
          "SELECT id, state, creator, target_url FROM ci_statuses WHERE sha = ? AND context = ? ORDER BY id DESC LIMIT 1",
          sha,
          ctx,
        )
        .toArray()[0];
    let c: ReqCheck | undefined;
    let s: ReqStatus | undefined;
    let report: CheckSource | undefined;
    if (wantsRunner) {
      c = sql
        .exec<ReqCheck>(
          `SELECT ${cols} FROM ci_checks c WHERE c.head_sha = ? AND c.name = ? AND c.kind = 'job' AND ${current} ORDER BY c.id DESC LIMIT 1`,
          sha,
          ctx,
        )
        .toArray()[0];
      if (c === undefined) {
        const r = sql
          .exec<ReqCheck>(
            `SELECT ${cols} FROM ci_checks c WHERE c.head_sha = ? AND c.name = ? AND c.kind = 'check' ORDER BY c.id DESC LIMIT 1`,
            sha,
            ctx,
          )
          .toArray()[0];
        const st = r !== undefined ? undefined : newestStatus();
        report =
          r !== undefined
            ? fromCheck(r)
            : st !== undefined
              ? fromStatus(st)
              : undefined;
      }
    } else {
      c = sql
        .exec<ReqCheck>(
          `SELECT ${cols} FROM ci_checks c WHERE c.head_sha = ? AND c.name = ? AND (c.kind = 'check' OR ${current}) ORDER BY c.id DESC LIMIT 1`,
          sha,
          ctx,
        )
        .toArray()[0];
      s = newestStatus();
    }
    const one = (state: RequiredCheck["state"], satisfied_by?: CheckSource) =>
      checks.push({
        context: ctx,
        app_id: wantsRunner ? RUNNER_APP_ID : null,
        state,
        satisfied_by: satisfied_by ?? null,
        reported_by: report ?? null,
      });
    if (
      c !== undefined &&
      c.status === "completed" &&
      PASSING.includes(c.conclusion ?? "")
    ) {
      one("success", fromCheck(c));
      continue;
    }
    if (s?.state === "success") {
      one("success", fromStatus(s));
      continue;
    }
    if (c === undefined && s === undefined) {
      if (report !== undefined) {
        reported.push(ctx);
        one("reported");
      } else {
        missing.push(ctx);
        one("missing");
      }
      continue;
    }
    const checkFail = c !== undefined && c.status === "completed";
    const statusFail =
      s !== undefined && (s.state === "failure" || s.state === "error");
    // Still running (a check in progress or a pending status) is pending, not failing.
    if (
      (c !== undefined && c.status !== "completed") ||
      s?.state === "pending"
    ) {
      pending.push(ctx);
      one("pending");
    } else if (checkFail || statusFail) {
      failing.push(ctx);
      one("failure");
    } else one("pending");
  }
  const state =
    failing.length > 0
      ? "failure"
      : missing.length > 0 || pending.length > 0 || reported.length > 0
        ? "pending"
        : "success";
  return { state, missing, failing, pending, reported, checks };
}

/** No `permissions:` anywhere: GitHub's restricted default. */
const DEFAULT_JOB_PERMS = { contents: "read", metadata: "read" };

/**
 * Is job `job` of run `run`, attempt `att`, still running (for a job token: authorize asks
 * through policy())? Its run's current attempt, not completed. No subrequests.
 */
export function jobLive(
  sql: SqlStorage,
  run: number,
  job: number,
  att: number,
): boolean {
  ensureSchema(sql);
  return (
    sql
      .exec(
        `SELECT 1 FROM ci_checks c JOIN ci_runs r ON r.id = c.run_id
         WHERE c.id = ? AND c.kind = 'job' AND c.run_id = ? AND c.attempt = ? AND r.attempt = ? AND c.status != 'completed' AND r.status != 'completed'`,
        job,
        run,
        att,
        att,
      )
      .toArray().length > 0
  );
}

/** Ops the Repo DO's `ci(op, args)` runs. Each returns plain data, or a CiError. */
// ---- conditional reads (docs/api/v3.md, "Conditional requests"; ci/api.ts condPage) ----

/** Ops that only read CI's tables. Every other op bumps CI's change counter (over-bumping only costs a cache miss). */
const READ_OPS = new Set([
  "logRetention",
  "logAllowed",
  "listRuns",
  "getRun",
  "runJobs",
  "getJob",
  "logInfo",
  "commitStates",
  "listWorkflows",
  "getWorkflow",
  "listSecrets",
  "getSecret",
  "publicKey",
  "runLogs",
  "listStatuses",
  "combinedStatus",
  "rollup",
  "getCheck",
  "checksForRef",
  "checksForSuite",
  "suitesForRef",
  "getSuite",
  "events",
  "requiredChecks",
  "resolve",
  "artifactsForRun",
  "artifactZip",
  "listArtifacts",
  "getArtifact",
  "summaryInfo",
  "listVariables",
  "getVariable",
  "listAnnotations",
  "annotationsForSha",
]);

/**
 * CI's change counter (ci_meta "version"): bumped around every write op and every alarm turn that writes (ciAlarm).
 * It never reuses a number: an idle alarm turn puts the counter back but records the number it showed meanwhile as
 * "burned", and the next bump goes past it, so an ETag a client saw during that turn never names other content.
 */
export function bumpCiVersion(sql: SqlStorage): void {
  ensureSchema(sql);
  sql.exec(
    `INSERT INTO ci_meta (k, v) VALUES ('version', CAST(? AS TEXT)) ON CONFLICT(k) DO UPDATE SET v = CAST(MAX(CAST(v AS INTEGER), ?) + 1 AS TEXT)`,
    burnedCiVersion(sql) + 1,
    burnedCiVersion(sql),
  );
}

function burnedCiVersion(sql: SqlStorage): number {
  return Number(
    sql
      .exec<{ v: string }>("SELECT v FROM ci_meta WHERE k = 'burned'")
      .toArray()[0]?.v ?? 0,
  );
}

/**
 * The version a read answers at: the counter, and for a ref the commit it names now (a branch
 * that moves changes the answer with no CI write).
 */
function ciVersion(s: CiStore, ref: unknown): string {
  const n = s.meta("version") ?? "0";
  return typeof ref === "string" ? `${n}:${s.resolve(ref)?.sha ?? "-"}` : n;
}

/** How long a dispatch's token still works after its last run completed: the runner's last log and artifact uploads. */
export const SCOPE_GRACE_MS = 15 * 60_000;

/**
 * Why a runner's request for dispatch `args.$dispatch` is refused, or undefined. The dispatch must be
 * known here and live (a run not yet completed, or one completed within SCOPE_GRACE_MS), and the
 * request must name something of its own: `$job`, `$run`, `$artifact`, or `$register` (a run of
 * this dispatch; a re-run only of the run the dispatch was made for). Indexed lookups only.
 */
export function dispatchScope(
  sql: SqlStorage,
  args: Record<string, unknown>,
  now = Date.now(),
): string | undefined {
  const d = String(args.$dispatch);
  const row = sql
    .exec<{ run_id: number | null }>(
      "SELECT run_id FROM ci_dispatches WHERE id = ?",
      d,
    )
    .toArray()[0];
  if (row === undefined) return "this token's dispatch isn't known here";
  const runs = sql
    .exec<{ n: number; live: number; last: number }>(
      "SELECT COUNT(*) AS n, COALESCE(SUM(status != 'completed'), 0) AS live, COALESCE(MAX(updated_at), 0) AS last FROM ci_runs WHERE dispatch_id = ?",
      d,
    )
    .one();
  if (runs.n > 0 && runs.live === 0 && runs.last < now - SCOPE_GRACE_MS)
    return "this token's dispatch has ended";
  const dispatchOf = (q: string, id: unknown) =>
    Number.isSafeInteger(Number(id))
      ? sql.exec<{ d: string }>(q, Number(id)).toArray()[0]?.d
      : undefined;
  if (args.$register === true) {
    const rerun =
      args.runId === undefined || args.runId === null
        ? undefined
        : Number(args.runId);
    return rerun === undefined || rerun === row.run_id
      ? undefined
      : "that run isn't this token's dispatch's";
  }
  if (args.$job !== undefined)
    return dispatchOf(
      "SELECT r.dispatch_id AS d FROM ci_checks c JOIN ci_runs r ON r.id = c.run_id WHERE c.id = ?",
      args.$job,
    ) === d
      ? undefined
      : "that job isn't this token's dispatch's";
  if (args.$run !== undefined)
    return dispatchOf(
      "SELECT dispatch_id AS d FROM ci_runs WHERE id = ?",
      args.$run,
    ) === d
      ? undefined
      : "that run isn't this token's dispatch's";
  if (args.$artifact !== undefined)
    return dispatchOf(
      "SELECT r.dispatch_id AS d FROM ci_artifacts a JOIN ci_runs r ON r.id = a.run_id WHERE a.id = ?",
      args.$artifact,
    ) === d
      ? undefined
      : "that artifact isn't this token's dispatch's";
  return "a runner's request names its job, run or artifact";
}

/** An op argument as text: strings and scalars as written, a missing one as `fallback`. */
const text = (v: unknown, fallback = ""): string =>
  v === undefined || v === null
    ? fallback
    : typeof v === "string"
      ? v
      : typeof v === "number" || typeof v === "boolean" || typeof v === "bigint"
        ? String(v)
        : JSON.stringify(v);

/**
 * Every CI op through the Repo DO. A write bumps the counter before and after it, so no read can
 * pair a new body with an old version. A read sent with `$cond` (the caller's login, the URL, its
 * If-None-Match) answers `{$version, $body}`, or `{$version, $notModified, total_count}` when the
 * client already has this version: the same tag the v3 router's conditional() makes, so no body
 * crosses the call. One call either way.
 */
export async function ciOp(
  storage: DurableObjectStorage,
  env: Env,
  op: string,
  args: Record<string, unknown>,
): Promise<Json> {
  // A runner's request (its dispatch token, ci/dispatchtoken.ts): only its own dispatch's things.
  if (args.$dispatch !== undefined) {
    const why = dispatchScope(storage.sql, args);
    if (why !== undefined) return err(403, why);
  }
  const write = !READ_OPS.has(op);
  if (write) bumpCiVersion(storage.sql);
  const out = await ciOpRaw(storage, env, op, args);
  if (write) bumpCiVersion(storage.sql);
  const cond = args.$cond as
    | { who: string; url: string; inm: string | null }
    | undefined;
  if (cond === undefined || write || isErr(out)) return out;
  const version = ciVersion(
    new CiStore(storage, env, text(args.repo)),
    args.ref,
  );
  const tag = await conditionalTag(cond.who, cond.url, version);
  if (ifNoneMatchHas(cond.inm, tag))
    return {
      $version: version,
      $notModified: true,
      total_count:
        isJsonObject(out) && typeof out.total_count === "number"
          ? out.total_count
          : 0,
    };
  return { $version: version, $body: out };
}

/**
 * A job or check run as one GET answers it: past 90 days its steps and output.text come back from
 * the archive in R2 (ci/retention.ts), one read. Lists leave them out (each says `archived_at`).
 */
async function withArchive<T>(s: CiStore, id: number, out: T): Promise<T> {
  if (isErr(out)) return out;
  const row = s.checkRow(id);
  if (row === undefined || row.archived_at === null) return out;
  const a = await readCheckArchive(s.env.packs, s.key, row);
  if (a === undefined) return out;
  const o = out as Record<string, unknown>;
  if ("steps" in o && a.steps !== null)
    o.steps = steps(JSON.stringify(a.steps));
  if ("output" in o && typeof o.output === "object" && a.text !== null)
    (o.output as Record<string, unknown>).text = a.text;
  return out;
}

// ---- secrets at rest (at-rest.ts): sealed and opened here, outside the store's transactions ----

const NO_KEYS = err(
  503,
  "this instance has no CI_SECRETS_KEYS, so it can't keep secrets (docs/selfhost/deploy.md)",
);

/** Open the stored secrets a run gets; one that doesn't open is left out (and logged). */
async function openSecrets(
  s: CiStore,
  stored: Record<string, string>,
): Promise<Record<string, string>> {
  const names = Object.keys(stored);
  if (names.length === 0) return {};
  const at = await atRest(s.env, s.key);
  const out: Record<string, string> = {};
  for (const name of names) {
    const v = stored[name] ?? "";
    const o = await openStored(at, name, v);
    if (o === undefined) {
      console.error(
        `ci: secret ${name} of ${s.key} doesn't open with CI_SECRETS_KEYS`,
      );
      continue;
    }
    out[name] = o.text;
    if (o.stale && at !== undefined)
      s.resealSecret(name, v, await at.seal(name, o.text));
  }
  return out;
}

const openStored = (at: AtRest | undefined, name: string, stored: string) =>
  at !== undefined ? at.open(name, stored) : openPlainOnly(stored);

/** The name the private key is sealed under: no secret can have it (names are [A-Z0-9_]). */
const SK_NAME = "secrets_sk";

/**
 * The repository's public key, made on first use. A kept pair whose private key doesn't open here
 * is replaced: one a restore brought from another repository (bound to that one), or one under a
 * key no longer listed. Values sealed to the old key are refused (key_id), so clients fetch this.
 */
async function publicKey(s: CiStore): Promise<Json> {
  const at = await atRest(s.env, s.key);
  const had = s.keyPair();
  if (
    had !== undefined &&
    (await openStored(at, SK_NAME, had.skStored)) !== undefined
  )
    return { key_id: had.id, key: had.pk };
  if (at === undefined) return NO_KEYS;
  const kp = newKeyPair();
  return s.setKeyPair(
    b64(kp.publicKey),
    await at.seal(SK_NAME, b64(kp.secretKey)),
    had?.skStored,
  );
}

async function putSecret(
  s: CiStore,
  args: Record<string, unknown>,
): Promise<Json> {
  const name = String(args.name);
  const at = await atRest(s.env, s.key);
  if (at === undefined) return NO_KEYS;
  let value: string;
  if (typeof args.encrypted === "string") {
    const pair = s.keyPair();
    if (pair === undefined)
      return err(
        422,
        "key_id is not this repository's current public key; fetch actions/secrets/public-key",
      );
    const sk = await at.open(SK_NAME, pair.skStored);
    const bytes = sk !== undefined ? unb64(sk.text) : undefined;
    if (sk === undefined || bytes === undefined)
      return err(
        503,
        "this repository's secrets key doesn't open with CI_SECRETS_KEYS",
      );
    if (sk.stale) s.resealKey(pair.skStored, await at.seal(SK_NAME, sk.text));
    const v = s.openSealed(args.encrypted, text(args.keyId), pair, bytes);
    if (isErr(v)) return v;
    value = v;
  } else value = String(args.value);
  const bad = s.checkSecret(value);
  if (bad !== undefined) return bad;
  return s.putSecret(name, await at.seal(name, value));
}

async function ciOpRaw(
  storage: DurableObjectStorage,
  env: Env,
  op: string,
  args: Record<string, unknown>,
): Promise<Json> {
  const s = new CiStore(storage, env, text(args.repo));
  const n = (k: string) => Number(args[k]);
  const lim = () => [n("limit"), n("offset")] as const;
  switch (op) {
    case "register": {
      const out = s.register(args as never);
      if (isErr(out)) return out;
      await s.armWatchdog();
      return { ...out, secrets: await openSecrets(s, out.secrets) };
    }
    case "jobUpdate": {
      const out = s.jobUpdate(n("id"), args.update as never);
      if (isErr(out) || !("mint" in out)) return out;
      const token = await mintJobToken(env, out.mint);
      return token !== undefined
        ? { cancel: out.cancel, token }
        : { cancel: out.cancel };
    }
    case "concurrency":
      return concurrencyOp(s, args);
    case "logAllowed":
      return s.logAllowed(n("id"));
    case "logStored":
      return s.logStored(
        n("id"),
        args.seq === undefined ? undefined : n("seq"),
      );
    case "listRuns":
      return s.listRuns(args.filter as never, ...lim());
    case "getRun":
      return s.getRun(n("id"));
    case "runJobs":
      return s.runJobs(
        n("id"),
        args.all === true,
        args.attempt === null || args.attempt === undefined
          ? undefined
          : n("attempt"),
        ...lim(),
      );
    case "getJob":
      return withArchive(s, n("id"), s.getJob(n("id")));
    case "logInfo":
      return s.logInfo(n("id"));
    case "commitStates":
      return s.commitStates(args.shas as string[]);
    case "listWorkflows":
      return s.listWorkflows(...lim());
    case "getWorkflow":
      return s.getWorkflow(String(args.workflow));
    case "workflowDispatch":
      return s.workflowDispatch(args as never);
    case "triggerDispatches":
      // The answer per item, null for a cancellation (it has no dispatch).
      return (await s.triggerDispatches(args.items as never)).map(
        (d) => d ?? null,
      );
    case "dispatch":
      return s.newDispatch(args.dispatch as never);
    case "approve": {
      const out = s.approve(n("id"), args.actor as Who);
      if (!isErr(out)) await s.armWatchdog();
      return out;
    }
    case "rerun": {
      const out = s.rerun(n("id"), args.failedOnly === true, args.actor as Who);
      if (!isErr(out)) await s.armWatchdog();
      return out;
    }
    case "dispatchSent":
      return s.dispatchSent(String(args.id));
    case "dispatchRefused":
      return s.dispatchRefused(
        String(args.id),
        text(args.message, "CI minutes used up"),
        Date.now(),
        typeof args.title === "string" ? args.title : undefined,
        typeof args.context === "string" ? args.context : undefined,
      );
    case "dispatchFailed":
      return s.dispatchFailed(
        String(args.id),
        text(args.error, "the runner did not take it"),
      );
    case "cancel":
      return s.cancel(n("id"));
    case "listVariables":
      return s.listVariables(...lim());
    case "getVariable":
      return s.getVariable(String(args.name));
    case "putVariable":
      return s.putVariable(
        String(args.name),
        args.value === undefined ? undefined : text(args.value),
        {
          create: args.create === true,
          ...(typeof args.rename === "string" ? { rename: args.rename } : {}),
        },
      );
    case "deleteVariable":
      return s.deleteVariable(String(args.name));
    case "listSecrets":
      return s.listSecrets(...lim());
    case "getSecret":
      return s.getSecret(String(args.name));
    case "publicKey":
      return await publicKey(s);
    case "putSecret":
      return await putSecret(s, args);
    case "runLogs":
      return s.runLogs(n("id"), n("max"));
    case "deleteSecret":
      return s.deleteSecret(String(args.name));
    case "createStatus":
      return s.createStatus(
        String(args.sha),
        args.status as never,
        args.actor as Who,
      );
    case "listStatuses":
      return s.listStatuses(String(args.ref), ...lim());
    case "combinedStatus":
      return s.combinedStatus(String(args.ref), ...lim());
    case "rollup":
      return s.rollup(String(args.ref), ...lim());
    case "createCheck":
      return s.createCheck(
        args.check as never,
        args.actor as Who,
        (args.annotations as Annotation[] | undefined) ?? [],
      );
    case "updateCheck":
      return s.updateCheck(
        n("id"),
        args.patch as never,
        args.actor as Who,
        (args.annotations as Annotation[] | undefined) ?? [],
      );
    case "listAnnotations":
      return listAnnotations(s.sql, s.b.html, n("id"), ...lim());
    case "annotationsForSha": {
      const r = s.resolve(String(args.ref));
      if (r === undefined)
        return {
          $error: 404,
          message: `No commit found for SHA: ${String(args.ref)}`,
        };
      return annotationsForSha(
        s.sql,
        s.b.html,
        r.sha,
        typeof args.path === "string" ? args.path : undefined,
        Math.min(n("limit"), MAX_FOR_SHA),
        n("offset"),
      );
    }
    case "getCheck":
      return withArchive(s, n("id"), s.getCheck(n("id")));
    case "checksForRef":
      return s.checksForRef(String(args.ref), args.filter as never, ...lim());
    case "checksForSuite":
      return s.checksForSuite(n("id"), args.filter as never, ...lim());
    case "suitesForRef":
      return s.suitesForRef(String(args.ref), ...lim());
    case "getSuite":
      return s.getSuite(n("id"));
    case "events":
      return s.events(n("after"), n("limit"));
    // GitHub's artifact-and-log-retention (ci/retention.ts): days, and the most allowed.
    case "logRetention":
      return {
        days: retentionDays(s.sql),
        maximum_allowed_days: MAX_RETENTION_DAYS,
      };
    case "setLogRetention": {
      const days = args.days;
      if (
        typeof days !== "number" ||
        !Number.isInteger(days) ||
        days < 1 ||
        days > MAX_RETENTION_DAYS
      )
        return err(
          422,
          `days must be a whole number of days from 1 to ${MAX_RETENTION_DAYS}`,
        );
      setRetentionDays(s.sql, days);
      return { days, maximum_allowed_days: MAX_RETENTION_DAYS };
    }
    case "requiredChecks":
      return requiredChecksState(
        s.sql,
        String(args.sha),
        args.contexts as string[],
      );
    case "resolve":
      return (
        s.resolve(String(args.ref)) ??
        err(404, `No commit found for ref ${text(args.ref, "undefined")}`)
      );
    case "uploadOwn": {
      // An artifact's or cache entry's multipart upload that just started (repo/uploads.ts): the
      // alarm aborts it at `until` unless its done or abort forgets it first.
      const until = Number(args.until);
      if (typeof args.key !== "string" || typeof args.uploadId !== "string")
        return err(400, "key and uploadId are required");
      Uploads.ownUpload(s.sql, args.key, args.uploadId, until);
      await retainBy(s.storage, "uploads", Math.max(until, Date.now()));
      return {};
    }
    default:
      // done and abort forget the upload they end (`uploadId`), whatever else they do.
      if (typeof args.uploadId === "string" && /(Done|Abort)$/.test(op))
        Uploads.forgetUpload(s.sql, args.uploadId);
      return op.startsWith("cache")
        ? cacheOp(s, op, args)
        : artifactOp(s, op, args);
  }
}

/**
 * The Repo DO's alarm: the watchdog (and nothing at all for a repository without CI). `repo` is the
 * repository's full name, from the Repo DO's own identity: the alarm has no request to name it,
 * and the store names the repository in everything it builds (URLs, node ids, dispatches).
 */
/** How soon CI's alarm step runs again after one that threw (ciAlarm). */
export const CI_ALARM_RETRY_MS = 60_000;

export async function ciAlarm(
  storage: DurableObjectStorage,
  env: Env,
  repo: string,
): Promise<void> {
  const sql = storage.sql;
  const has = sql
    .exec<{ n: number }>(
      "SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'ci_runs'",
    )
    .one().n;
  if (has === 0) return;
  // Bumped before the work, so a read during it can't pair what it writes with the old version;
  // and if the turn changed nothing (no row written, here or by a request served meanwhile), put
  // back, so an alarm turn that only looked leaves every CI ETag as it was. Any alarm turn runs
  // this (a record pass's, retention's), and a moved ETag costs every client a full response.
  // The number shown during the turn is burned, never reused: a client that read then holds an
  // ETag no later content will carry.
  const before = ciCounter(sql);
  bumpCiVersion(sql);
  const changes = totalChanges(sql);
  const s = new CiStore(storage, env, repo);
  // Dispatches no runner has taken yet, a few per alarm; then the watchdog (which re-arms).
  // Whatever throws on the way, CI's work stays due: look again in a minute (CI_ALARM_RETRY_MS),
  // or it waits for whatever alarm another pass sets next, and an idle repository may set none.
  // Then throw on, for the Repo DO's alarm to log.
  try {
    const { SEND_IN_ALARM_MS, trySend } = await import("./runner");
    await s.retryDispatches((d) => trySend(env, d, SEND_IN_ALARM_MS));
    await s.watchdog();
  } catch (e) {
    await alarmBy(storage, Date.now() + CI_ALARM_RETRY_MS);
    throw e;
  }
  if (totalChanges(sql) === changes) {
    sql.exec(
      "INSERT OR REPLACE INTO ci_meta (k, v) VALUES ('burned', ?)",
      String(ciCounter(sql)),
    );
    sql.exec("UPDATE ci_meta SET v = ? WHERE k = 'version'", String(before));
  } else bumpCiVersion(sql);
}

function ciCounter(sql: SqlStorage): number {
  return Number(
    sql
      .exec<{ v: string }>("SELECT v FROM ci_meta WHERE k = 'version'")
      .toArray()[0]?.v ?? 0,
  );
}
/** Rows written on this database since it opened (SQLite's total_changes()). */
function totalChanges(sql: SqlStorage): number {
  return sql.exec<{ n: number }>("SELECT total_changes() AS n").one().n;
}
