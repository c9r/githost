// The ci aspect's workflows, runs and a run's jobs (migrations/ci/0002-runs.sql). A job is a ci_checks
// row of kind `job`, written through CiSql.insertCheck so the newest per name at its head counts as a
// check does. Every read is bounded: by primary key, by one index range, or by RUN_WINDOW index entries.
import * as ActsSql from "../acts/acts-sql.ts";
import * as Acts from "../acts/acts.ts";
import type { SqlStorage } from "@cloudflare/workers-types";
import { capPerms, type JobPerms } from "@githost/lib/claims";
import { pastCounting } from "@githost/lib/page-skip";
import * as ProvenanceSql from "../provenance/provenance-sql.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Events from "../events/events.ts";
import type * as Ci from "./ci.ts";
import * as CiAsks from "./ci-asks.ts";
import * as CiDispatchSql from "./ci-dispatch-sql.ts";
import * as CiSql from "./ci-sql.ts";

/** The most index entries one runs page walks when it filters by more than one key. */
const RUN_WINDOW = 1000;

/** A job page's most jobs (GitHub's 256 jobs per workflow run fit in three). */
const MAX_JOBS_PAGE = 100;

const STATUSES: readonly string[] = [
  "queued",
  "in_progress",
  "completed",
  "waiting",
  "requested",
  "pending",
];

type WorkflowRow = {
  readonly workflowId: number;
  readonly path: string;
  readonly name: string;
  readonly state: Ci.WorkflowState;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly asks: string;
};

const WORKFLOW_COLUMNS =
  "workflow_id AS workflowId, path, name, state, created_at AS createdAt, updated_at AS updatedAt, asks";

const fromWorkflowRow = (
  repoId: number,
  { asks, ...r }: WorkflowRow,
): Ci.WorkflowVal => ({ repoId, ...r, ...CiAsks.unstarted(asks) });

/** What a workflow is when a run first comes from it: its file and its `name:`. */
interface WorkflowInsert {
  readonly path: string;
  readonly name: string;
}

/** The workflow at `path`, made the first time a run comes from it; its name follows the file. */
function registerWorkflow(
  sql: SqlStorage,
  repoId: number,
  w: WorkflowInsert,
  now: number,
): Ci.WorkflowVal {
  const row = sql
    .exec<WorkflowRow>(
      "INSERT INTO ci_workflows (path, name, created_at, updated_at) VALUES (?, ?, ?, ?) " +
        "ON CONFLICT (path) DO UPDATE SET name = excluded.name, " +
        "updated_at = CASE WHEN ci_workflows.name = excluded.name THEN ci_workflows.updated_at " +
        "ELSE excluded.updated_at END RETURNING " +
        WORKFLOW_COLUMNS,
      w.path,
      w.name,
      now,
      now,
    )
    .one();
  return fromWorkflowRow(repoId, row);
}

function selectWorkflow(
  sql: SqlStorage,
  repoId: number,
  workflowId: number,
): Ci.WorkflowVal | undefined {
  const row = sql
    .exec<WorkflowRow>(
      "SELECT " + WORKFLOW_COLUMNS + " FROM ci_workflows WHERE workflow_id = ?",
      workflowId,
    )
    .toArray()[0];
  return row === undefined ? undefined : fromWorkflowRow(repoId, row);
}

function workflowAt(
  sql: SqlStorage,
  repoId: number,
  path: string,
): Ci.WorkflowVal | undefined {
  const row = sql
    .exec<WorkflowRow>(
      "SELECT " + WORKFLOW_COLUMNS + " FROM ci_workflows WHERE path = ?",
      path,
    )
    .toArray()[0];
  return row === undefined ? undefined : fromWorkflowRow(repoId, row);
}

/** The paths of the workflows that are off. */
function disabledPaths(sql: SqlStorage): ReadonlySet<string> {
  return new Set(
    sql
      .exec<{ path: string }>(
        "SELECT path FROM ci_workflows WHERE state != 'active'",
      )
      .toArray()
      .map((r) => r.path),
  );
}

/** Forget what every workflow asks for: the default branch's are about to be read again. */
function clearAsks(sql: SqlStorage): void {
  sql.exec("UPDATE ci_workflows SET asks = '[]' WHERE asks != '[]'");
}

function setAsks(
  sql: SqlStorage,
  path: string,
  asks: readonly CiAsks.Ask[],
): void {
  sql.exec(
    "UPDATE ci_workflows SET asks = ? WHERE path = ?",
    CiAsks.stored(asks),
    path,
  );
}

function setWorkflowState(
  sql: SqlStorage,
  path: string,
  state: Ci.WorkflowState,
  now: number,
): void {
  sql.exec(
    "UPDATE ci_workflows SET state = ?, updated_at = ? WHERE path = ? AND state != ?",
    state,
    now,
    path,
    state,
  );
}

/** Workflows by id after `after`, at most `limit`. */
function selectWorkflows(
  sql: SqlStorage,
  repoId: number,
  after: number,
  limit: number,
  skip = 0,
): Ci.WorkflowVal[] {
  return sql
    .exec<WorkflowRow>(
      "SELECT " +
        WORKFLOW_COLUMNS +
        " FROM ci_workflows WHERE workflow_id > ? ORDER BY workflow_id LIMIT ? OFFSET ?",
      after,
      limit,
      skip,
    )
    .toArray()
    .map((r) => fromWorkflowRow(repoId, r));
}

/** The most workflows a repository's count walks. */
const MAX_COUNTED_WORKFLOWS = 5000;

/** How many workflows the repository has, up to MAX_COUNTED_WORKFLOWS. */
function countWorkflows(sql: SqlStorage): number {
  return sql
    .exec<{ n: number }>(
      "SELECT COUNT(*) AS n FROM (SELECT 1 FROM ci_workflows LIMIT ?)",
      MAX_COUNTED_WORKFLOWS,
    )
    .one().n;
}

type RunRow = {
  readonly runId: number;
  readonly workflowId: number;
  readonly workflowPath: string;
  readonly workflowName: string;
  readonly workflowState: Ci.WorkflowState;
  readonly runNumber: number;
  readonly attempt: number;
  readonly title: string | null;
  readonly event: string;
  readonly headOid: string;
  readonly headBranch: string | null;
  readonly actorId: number;
  readonly actorOwnerId: number | null;
  readonly triggeringActorId: number;
  readonly triggeringActorOwnerId: number | null;
  readonly status: Ci.Status;
  readonly conclusion: Ci.Conclusion | null;
  readonly suiteId: number;
  readonly cancelRequested: number;
  readonly canceledWhy: "asked" | "replaced" | "group" | null;
  readonly canceledById: number | null;
  readonly canceledByOwnerId: number | null;
  readonly canceledForRun: number | null;
  readonly approvedById: number | null;
  readonly approvedByOwnerId: number | null;
  readonly approvedAt: number | null;
  readonly noSecrets: string | null;
  readonly pulls: string;
  readonly version: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly startedAt: number;
};

const RUN_COLUMNS =
  "r.run_id AS runId, r.workflow_id AS workflowId, w.path AS workflowPath, w.name AS workflowName, " +
  "w.state AS workflowState, r.run_number AS runNumber, r.attempt AS attempt, r.title AS title, r.event AS event, " +
  "r.head_oid AS headOid, r.head_branch AS headBranch, r.actor_id AS actorId, " +
  "r.actor_owner_id AS actorOwnerId, r.triggering_actor_id AS triggeringActorId, " +
  "r.triggering_actor_owner_id AS triggeringActorOwnerId, r.status AS status, " +
  "r.conclusion AS conclusion, r.suite_id AS suiteId, r.cancel_requested AS cancelRequested, " +
  "r.canceled_why AS canceledWhy, r.canceled_by_id AS canceledById, " +
  "r.canceled_by_owner_id AS canceledByOwnerId, r.canceled_for_run AS canceledForRun, " +
  "r.approved_by_id AS approvedById, r.approved_by_owner_id AS approvedByOwnerId, " +
  "r.approved_at AS approvedAt, r.no_secrets AS noSecrets, r.pulls AS pulls, r.version AS version, r.created_at AS createdAt, " +
  "r.updated_at AS updatedAt, r.started_at AS startedAt";

const RUN_FROM =
  " FROM ci_runs r JOIN ci_workflows w ON w.workflow_id = r.workflow_id";

const numbers = (json: string): number[] => {
  const v: unknown = JSON.parse(json);
  return Array.isArray(v)
    ? v.filter((x): x is number => typeof x === "number")
    : [];
};

function cancelWhyOf(r: RunRow): Ci.CancelWhy | null {
  switch (r.canceledWhy) {
    case "asked":
      return {
        kind: "asked",
        by:
          r.canceledById === null
            ? null
            : { accountId: r.canceledById, ownerId: r.canceledByOwnerId },
      };
    case "replaced":
      return r.canceledForRun === null
        ? null
        : { kind: "replaced", run: r.canceledForRun };
    case "group":
      return { kind: "group" };
    case null:
      return null;
  }
}

function fromRunRow(repoId: number, r: RunRow): Ci.RunVal {
  return {
    repoId,
    runId: r.runId,
    version: String(r.version),
    workflowId: r.workflowId,
    workflowPath: r.workflowPath,
    workflowName: r.workflowName,
    workflowState: r.workflowState,
    runNumber: r.runNumber,
    attempt: r.attempt,
    title: r.title,
    event: r.event,
    headOid: r.headOid,
    headBranch: r.headBranch,
    actor: { accountId: r.actorId, ownerId: r.actorOwnerId },
    triggeringActor: {
      accountId: r.triggeringActorId,
      ownerId: r.triggeringActorOwnerId,
    },
    status: r.status,
    conclusion: r.conclusion,
    suiteId: r.suiteId,
    cancelRequested: r.cancelRequested !== 0,
    canceled: cancelWhyOf(r),
    approved:
      r.approvedById === null || r.approvedAt === null
        ? null
        : {
            by: { accountId: r.approvedById, ownerId: r.approvedByOwnerId },
            at: r.approvedAt,
          },
    noSecrets: r.noSecrets,
    // A single run's read fills it (selectRun).
    dispatch: null,
    pulls: numbers(r.pulls),
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    startedAt: r.startedAt,
  };
}

/** What a new run is: its workflow, what triggered it and where, and who. */
interface RunInsert {
  readonly workflowId: number;
  readonly title: string | null;
  readonly event: string;
  readonly headOid: Repo.Oid;
  readonly headBranch: string | null;
  readonly actor: Repo.Actor;
  readonly triggeringActor: Repo.Actor;
  readonly status: Ci.Status;
  readonly pulls: readonly number[];
  /** Its dispatch's. */
  readonly act: Acts.Id;
  readonly noSecrets: Ci.RunVal["noSecrets"];
}

/** The act that set run `runId`'s latest attempt going; nobody's for a run not here. */
function selectAct(sql: SqlStorage, runId: number): Acts.Id {
  return (
    sql
      .exec<{ act: number }>("SELECT act FROM ci_runs WHERE run_id = ?", runId)
      .toArray()[0]?.act ?? Acts.NOBODY
  );
}

/**
 * Whose act what run `runId` does is, for register.ts's hooks: whoever set it going's, and a
 * stranger's for a run of a fork's code, whoever started it.
 */
function selectBy(sql: SqlStorage, repoId: number, runId: number): Events.By {
  const row = sql
    .exec<{ act: number; fork: number }>(
      "SELECT act, event = 'pull_request' AND EXISTS (SELECT 1 FROM pulls p " +
        "WHERE p.number = json_extract(r.pulls, '$[0]') AND p.head_repo_id <> ?) AS fork " +
        "FROM ci_runs r WHERE run_id = ?",
      repoId,
      runId,
    )
    .toArray()[0];
  if (row === undefined) return { act: Acts.NOBODY };
  // Run again by a writer, what a stranger set off is still a stranger's.
  const stranger = ActsSql.selectCauses(sql, ActsSql.select(sql, row.act)).some(
    (a) => Acts.standingOf(a) === "stranger",
  );
  return { act: row.act, foreign: row.fork === 1 || stranger };
}

/** A run, its suite, and its number: the workflow's next. */
function insertRun(
  sql: SqlStorage,
  repoId: number,
  run: RunInsert,
  now: number,
): Ci.RunVal {
  const { suiteId } = sql
    .exec<{ suiteId: number }>(
      "INSERT INTO ci_suites (head_oid, head_branch, creator_id, creator_owner_id, created_at, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, ?) RETURNING suite_id AS suiteId",
      run.headOid,
      run.headBranch,
      run.actor.accountId,
      run.actor.ownerId,
      now,
      now,
    )
    .one();
  const { runId } = sql
    .exec<{ runId: number }>(
      "INSERT INTO ci_runs (workflow_id, run_number, title, event, head_oid, head_branch, actor_id, " +
        "actor_owner_id, triggering_actor_id, triggering_actor_owner_id, status, suite_id, pulls, created_at, " +
        "updated_at, started_at, act, no_secrets) VALUES (?1, (SELECT COALESCE(MAX(run_number), 0) + 1 " +
        "FROM ci_runs WHERE workflow_id = ?1), ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?13, ?13, ?14, ?15) " +
        "RETURNING run_id AS runId",
      run.workflowId,
      run.title,
      run.event,
      run.headOid,
      run.headBranch,
      run.actor.accountId,
      run.actor.ownerId,
      run.triggeringActor.accountId,
      run.triggeringActor.ownerId,
      run.status,
      suiteId,
      JSON.stringify(run.pulls),
      now,
      run.act,
      run.noSecrets,
    )
    .one();
  sql.exec(
    "UPDATE ci_suites SET run_id = ? WHERE suite_id = ?",
    runId,
    suiteId,
  );
  const made = selectRun(sql, repoId, runId);
  if (made === undefined) throw new Error("run missing after insert");
  return made;
}

/**
 * The people a run acts for: its actor (who pushed, dispatched, or last set its schedule) and
 * whoever set it off or ran it again. What its jobs write counts as theirs where a required review
 * asks for someone else (merge-gate.ts). [] for a run not here.
 */
function selectPeople(sql: SqlStorage, runId: number): Repo.AccountId[] {
  // Each as themselves, and as whom a required review counts them (an agent nobody gave a role, as the
  // agent above it that was given one), so neither approves what the run wrote.
  return ActsSql.peopleOf(sql, ActsSql.select(sql, selectAct(sql, runId)));
}

function selectRun(
  sql: SqlStorage,
  repoId: number,
  runId: number,
): Ci.RunVal | undefined {
  const row = sql
    .exec<RunRow>(
      "SELECT " + RUN_COLUMNS + RUN_FROM + " WHERE r.run_id = ?",
      runId,
    )
    .toArray()[0];
  if (row === undefined) return undefined;
  const run = fromRunRow(repoId, row);
  // A re-run that hasn't started: not planned yet, or refused (the payer's CI minutes).
  const waiting = CiDispatchSql.rerunWaiting(sql, runId);
  return waiting === undefined || waiting.state === "cancelled"
    ? run
    : {
        ...run,
        dispatch: {
          state: waiting.state,
          tries: waiting.tries,
          nextAt: waiting.nextAt,
          error: waiting.error,
        },
      };
}

/** GET /ci/runs' filters, each optional. `status` is a status or a conclusion, as GitHub's. */
interface RunFilter {
  readonly workflowId?: number | undefined;
  readonly headOid?: Repo.Oid | undefined;
  readonly branch?: string | undefined;
  readonly event?: string | undefined;
  readonly status?: Ci.Status | Ci.Conclusion | undefined;
  /** The account that started the run (its `actor`). */
  readonly actorId?: number | undefined;
}

/** One filter's column, its index, and its value. */
interface RunKey {
  readonly column: string;
  readonly index: string;
  readonly value: string | number;
}

/** The filters as keys, most selective first: the first leads the walk through its index. */
function runKeys(f: RunFilter): RunKey[] {
  const keys: RunKey[] = [];
  if (f.workflowId !== undefined)
    keys.push({
      column: "workflow_id",
      index: "ci_runs_workflow",
      value: f.workflowId,
    });
  if (f.headOid !== undefined)
    keys.push({ column: "head_oid", index: "ci_runs_head", value: f.headOid });
  if (f.branch !== undefined)
    keys.push({
      column: "head_branch",
      index: "ci_runs_branch",
      value: f.branch,
    });
  if (f.event !== undefined)
    keys.push({ column: "event", index: "ci_runs_event", value: f.event });
  if (f.actorId !== undefined)
    keys.push({ column: "actor_id", index: "ci_runs_actor", value: f.actorId });
  if (f.status !== undefined)
    keys.push(
      STATUSES.includes(f.status)
        ? { column: "status", index: "ci_runs_status", value: f.status }
        : {
            column: "conclusion",
            index: "ci_runs_conclusion",
            value: f.status,
          },
    );
  return keys;
}

/**
 * Runs newest first, before run `before` (a page's cursor), at most `limit`. The first filter walks
 * its index; any others filter a window of at most RUN_WINDOW of its entries. When a window ends
 * before the page fills, the page is short and its `next` continues after the window, so a page never
 * reads more than RUN_WINDOW rows however few of them match. A page asked by its number (`skip`
 * runs passed over) counts through the first page's window, so the two agree, and is refused where
 * that ends before the page fills: GitHub too answers a filtered list's first 1,000 runs only.
 */
function selectRuns(
  sql: SqlStorage,
  repoId: number,
  f: RunFilter,
  before: number | null,
  limit: number,
  skip = 0,
): Repo.Page<Ci.RunVal> {
  const [lead, ...rest] = runKeys(f);
  const below = before ?? Number.MAX_SAFE_INTEGER;
  const filtered = rest.length > 0;
  const window = filtered ? RUN_WINDOW : limit;
  const leadSkip = filtered ? 0 : skip;
  const leadSql =
    lead === undefined
      ? "SELECT run_id FROM ci_runs WHERE run_id < ? ORDER BY run_id DESC LIMIT ? OFFSET ?"
      : "SELECT run_id FROM ci_runs INDEXED BY " +
        lead.index +
        " WHERE " +
        lead.column +
        " = ? AND run_id < ? ORDER BY run_id DESC LIMIT ? OFFSET ?";
  const leadArgs: (string | number)[] =
    lead === undefined
      ? [below, window, leadSkip]
      : [lead.value, below, window, leadSkip];
  const restSql = rest.map((k) => " AND r." + k.column + " = ?").join("");
  const rows = sql
    .exec<RunRow>(
      "SELECT " +
        RUN_COLUMNS +
        " FROM (" +
        leadSql +
        ") x JOIN ci_runs r ON r.run_id = x.run_id JOIN ci_workflows w ON w.workflow_id = r.workflow_id" +
        " WHERE 1 = 1" +
        restSql +
        " ORDER BY r.run_id DESC LIMIT ? OFFSET ?",
      ...leadArgs,
      ...rest.map((k) => k.value),
      limit,
      filtered ? skip : 0,
    )
    .toArray();
  const items = rows.map((r) => fromRunRow(repoId, r));
  const last = items.at(-1);
  if (items.length === limit && last !== undefined)
    return { items, next: String(last.runId) };
  if (!filtered) return { items, next: null };
  const walked = sql
    .exec<{ n: number; low: number | null }>(
      "SELECT COUNT(*) AS n, MIN(run_id) AS low FROM (" + leadSql + ")",
      ...leadArgs,
    )
    .one();
  if (skip > 0 && walked.n === window) throw pastCounting();
  return {
    items,
    next:
      walked.n === window && walked.low !== null ? String(walked.low) : null,
  };
}

/** Each filter key's dimension in ci_run_counts (migrations/ci/0008-run-counts.sql). */
const COUNT_DIMS: Readonly<Record<string, string>> = {
  workflow_id: "workflow",
  head_oid: "head",
  head_branch: "branch",
  event: "event",
  actor_id: "actor",
  status: "status",
  conclusion: "conclusion",
};

/**
 * How many runs match `f`, from the totals the triggers keep: one row, never a count. Null with two
 * filters or more, which no row keeps (GET /ci/runs' `total`).
 */
function runTotal(sql: SqlStorage, f: RunFilter): number | null {
  const keys = runKeys(f);
  if (keys.length > 1) return null;
  const key = keys[0];
  const dim = key === undefined ? "" : (COUNT_DIMS[key.column] ?? null);
  if (dim === null) return null;
  const row = sql
    .exec<{ n: number }>(
      "SELECT n FROM ci_run_counts WHERE dim = ? AND value = ?",
      dim,
      key === undefined ? "" : String(key.value),
    )
    .toArray()[0];
  return row?.n ?? 0;
}

/** How many jobs run `runId` has at `attempt`: at most MAX_JOBS (256), one index range. */
function countJobs(sql: SqlStorage, runId: number, attempt: number): number {
  return sql
    .exec<{ n: number }>(
      "SELECT count(*) AS n FROM ci_checks WHERE run_id = ? AND attempt = ? AND kind = 'job'",
      runId,
      attempt,
    )
    .one().n;
}

const FAILED = "conclusion IN ('failure', 'timed_out', 'startup_failure')";

/** How run `runId`'s jobs at `attempt` stand, every one of them: one index range (≤256 rows). */
function countJobStates(
  sql: SqlStorage,
  runId: number,
  attempt: number,
): Ci.JobsPage["states"] {
  return sql
    .exec<{
      failed: number;
      canceled: number;
      running: number;
      waiting: number;
    }>(
      "SELECT count(CASE WHEN " +
        FAILED +
        " THEN 1 END) AS failed, " +
        "count(CASE WHEN conclusion = 'cancelled' THEN 1 END) AS canceled, " +
        "count(CASE WHEN status = 'in_progress' THEN 1 END) AS running, " +
        "count(CASE WHEN status NOT IN ('in_progress', 'completed') THEN 1 END) AS waiting " +
        "FROM ci_checks WHERE run_id = ? AND attempt = ? AND kind = 'job'",
      runId,
      attempt,
    )
    .one();
}

/** Run `runId`'s failed jobs at `attempt`, in the order they were made, at most 20. */
function selectFailing(
  sql: SqlStorage,
  runId: number,
  attempt: number,
): Ci.JobsPage["failing"] {
  return sql
    .exec<{ checkId: number; name: string }>(
      "SELECT check_id AS checkId, name FROM ci_checks " +
        "WHERE run_id = ? AND attempt = ? AND kind = 'job' AND " +
        FAILED +
        " ORDER BY check_id LIMIT 20",
      runId,
      attempt,
    )
    .toArray();
}

/** A run's jobs at `attempt`, in the order they were made, after job `after`, at most `limit`. */
function selectJobs(
  sql: SqlStorage,
  repoId: number,
  runId: number,
  attempt: number,
  after: number,
  limit: number,
  skip = 0,
): Ci.CheckVal[] {
  const retention = CiSql.retentionMs(sql);
  return sql
    .exec<CiSql.CheckRow>(
      "SELECT " +
        CiSql.CHECK_COLUMNS +
        " FROM ci_checks c" +
        CiSql.CHECK_RUN_JOIN +
        " WHERE c.run_id = ? AND c.attempt = ? AND c.check_id > ? ORDER BY c.check_id LIMIT ? OFFSET ?",
      runId,
      attempt,
      after,
      limit,
      skip,
    )
    .toArray()
    .map((r) => CiSql.fromCheckRow(repoId, r, retention));
}

/** A workflow job by id: undefined for an app's check run, which isn't a job. */
function selectJob(
  sql: SqlStorage,
  repoId: number,
  jobId: number,
): Ci.CheckVal | undefined {
  const found = CiSql.selectCheck(sql, repoId, jobId);
  return found?.kind === "job" ? found : undefined;
}

/**
 * Whose a running job's attempt is, and when they set it going: who it acts for (can()). That's when
 * the dispatch was made, which may have waited long before its run was.
 */
interface LiveJob {
  /** What started its run, in GitHub's names: `schedule` goes on after its agent retires. */
  readonly event: string;
  readonly triggeringActor: Repo.Actor;
  readonly setGoingAt: number;
}

/**
 * Job `job` of run `run`, attempt `attempt` while it's still running, for its GITHUB_TOKEN (can()):
 * its run's current attempt, and neither it nor the run completed, since a token dies with its job,
 * as GitHub's does (main's jobLive). Who set the attempt going, and when. One indexed
 * read.
 */
function jobLive(
  sql: SqlStorage,
  run: number,
  job: number,
  attempt: number,
): LiveJob | undefined {
  const row = sql
    .exec<{
      event: string;
      id: number;
      ownerId: number | null;
      setGoingAt: number;
    }>(
      "SELECT r.event AS event, r.triggering_actor_id AS id, r.triggering_actor_owner_id AS ownerId, " +
        "COALESCE((SELECT d.created_at FROM ci_registrations g JOIN ci_dispatches d " +
        "ON d.dispatch_id = g.dispatch_id WHERE g.run_id = r.run_id AND g.attempt = r.attempt), " +
        "r.started_at) AS setGoingAt FROM ci_checks c JOIN ci_runs r ON r.run_id = c.run_id " +
        "WHERE c.check_id = ? AND c.kind = 'job' AND c.run_id = ? AND c.attempt = ? " +
        "AND r.attempt = ? AND c.status != 'completed' AND r.status != 'completed'",
      job,
      run,
      attempt,
      attempt,
    )
    .toArray()[0];
  return row === undefined
    ? undefined
    : {
        event: row.event,
        triggeringActor: { accountId: row.id, ownerId: row.ownerId },
        setGoingAt: row.setGoingAt,
      };
}

/**
 * The runs `accountId` set going that haven't finished: how many, and the newest `limit` by name. An
 * index range a status, over what's unfinished now.
 */
function selectUnfinishedOf(
  sql: SqlStorage,
  accountId: number,
  limit: number,
): {
  readonly running: number;
  readonly runs: { readonly runId: number; readonly name: string }[];
} {
  const unfinished =
    "FROM ci_runs r WHERE r.triggering_actor_id = ? AND r.status IN (" +
    "'queued', 'in_progress', 'waiting', 'requested', 'pending')";
  return {
    running: sql
      .exec<{ n: number }>("SELECT count(*) AS n " + unfinished, accountId)
      .one().n,
    runs: sql
      .exec<{ runId: number; name: string }>(
        "SELECT r.run_id AS runId, (SELECT w.name FROM ci_workflows w " +
          "WHERE w.workflow_id = r.workflow_id) AS name " +
          unfinished +
          " ORDER BY r.run_id DESC LIMIT ?",
        accountId,
        limit,
      )
      .toArray(),
  };
}

/** What a runner's report sets on a job: its state, its steps, and when it started and ended. */
interface JobUpdate {
  readonly status: Ci.Status;
  readonly conclusion: Ci.Conclusion | null;
  readonly steps: readonly Ci.Step[];
  readonly startedAt: number | null;
  readonly completedAt: number | null;
  /** The check run's title and summary, when it ended for a cause (a job's runner writes none of its own). */
  readonly output?: { readonly title: string; readonly summary: string };
  /** Why it ended, when its steps didn't decide it. */
  readonly cause?: Ci.Cause | undefined;
}

/** A job's report, with its rank at its head kept, as CiSql.updateCheck keeps a check run's. */
function updateJob(
  sql: SqlStorage,
  repoId: number,
  before: Ci.CheckVal,
  u: JobUpdate,
  now: number,
): Ci.CheckVal {
  sql.exec(
    "UPDATE ci_checks SET status = ?, conclusion = ?, steps = ?, started_at = ?, completed_at = ?, " +
      "output_title = coalesce(?, output_title), output_summary = coalesce(?, output_summary), " +
      "cause = coalesce(?, cause), version = version + 1, updated_at = ? WHERE check_id = ? AND kind = 'job'",
    u.status,
    u.conclusion,
    JSON.stringify(u.steps),
    u.startedAt,
    u.completedAt,
    u.output?.title ?? null,
    u.output?.summary ?? null,
    u.cause ?? null,
    now,
    before.checkId,
  );
  sql.exec(
    "UPDATE ci_check_latest SET rank = ? WHERE head_oid = ? AND name = ? AND check_id = ?",
    CiSql.checkRank(u.status, u.conclusion),
    ProvenanceSql.codeOf(sql, before.headOid),
    before.name,
    before.checkId,
  );
  const after = CiSql.selectCheck(sql, repoId, before.checkId);
  if (after === undefined) throw new Error("job missing after update");
  return after;
}

/** A job's claims permissions as registered, null for the default. */
function selectJobPerms(sql: SqlStorage, jobId: number): JobPerms | null {
  const row = sql
    .exec<{ perms: string | null }>(
      "SELECT perms FROM ci_checks WHERE check_id = ? AND kind = 'job'",
      jobId,
    )
    .toArray()[0];
  return row?.perms === undefined || row.perms === null
    ? null
    : capPerms(JSON.parse(row.perms));
}

/**
 * What attempt `attempt` of run `runId` costs, in minutes, as main's plans-ci counted it (and GitHub
 * counts Actions minutes): each job that ran, from its start to its end, rounded up to a minute on
 * its own. Not the jobs a re-run carried from an earlier attempt (they started before this attempt
 * did), nor the approval a fork's run waits on, nor a job that ended before a machine was asked for
 * it (refused for minutes, cancelled, failed while it waited): no runner ran those. A job whose
 * machine was asked for and that ended before it reported a start (cancelled while its container
 * came up) has no start of its own, as GitHub shows it, and counts from when it was sent. One walk of the attempt's jobs (ci_checks_run), at most MAX_JOBS, each
 * found by its key in ci_job_plans.
 */
function selectAttemptMinutes(
  sql: SqlStorage,
  runId: number,
  attempt: number,
): number {
  return (
    sql
      .exec<{ minutes: number | null }>(
        "SELECT SUM(MAX(1, (c.completed_at - COALESCE(c.started_at, p.sent_at) + 59999) / 60000)) " +
          "AS minutes FROM ci_checks c JOIN ci_runs r ON r.run_id = c.run_id " +
          "JOIN ci_job_plans p ON p.job_id = c.check_id AND p.sent_at IS NOT NULL " +
          "WHERE c.run_id = ?1 AND c.attempt = ?2 AND c.kind = 'job' AND c.completed_at IS NOT NULL " +
          "AND COALESCE(c.started_at, p.sent_at) >= r.started_at " +
          "AND c.conclusion IS NOT 'action_required'",
        runId,
        attempt,
      )
      .one().minutes ?? 0
  );
}

/** Where one job of a run stands, for the run's rollup. */
interface JobState {
  readonly status: Ci.Status;
  readonly conclusion: Ci.Conclusion | null;
}

/** Every job of a run's attempt, by the run's index: at most a run's 256. */
function selectJobStates(
  sql: SqlStorage,
  runId: number,
  attempt: number,
): JobState[] {
  return sql
    .exec<{ status: Ci.Status; conclusion: Ci.Conclusion | null }>(
      "SELECT status, conclusion FROM ci_checks WHERE run_id = ? AND attempt = ? AND kind = 'job'",
      runId,
      attempt,
    )
    .toArray();
}

/** A run's status and conclusion, as its jobs settled them. */
function updateRunState(
  sql: SqlStorage,
  runId: number,
  state: JobState,
  now: number,
): void {
  sql.exec(
    "UPDATE ci_runs SET status = ?, conclusion = ?, version = version + 1, updated_at = ? WHERE run_id = ?",
    state.status,
    state.conclusion,
    now,
    runId,
  );
}

/**
 * A re-run's start: run `runId` is at `attempt` now, queued again, by `by` (its triggering actor),
 * its cancel cleared.
 */
function startAttempt(
  sql: SqlStorage,
  runId: number,
  attempt: number,
  {
    by,
    act,
    noSecrets,
  }: {
    readonly by: Repo.Actor;
    readonly act: Acts.Id;
    readonly noSecrets: Ci.RunVal["noSecrets"];
  },
  now: number,
): void {
  sql.exec(
    "UPDATE ci_runs SET attempt = ?, status = 'queued', conclusion = NULL, cancel_requested = 0, " +
      "triggering_actor_id = ?, triggering_actor_owner_id = ?, act = ?, no_secrets = ?, version = version + 1, updated_at = ?, " +
      "started_at = ? WHERE run_id = ?",
    attempt,
    by.accountId,
    by.ownerId,
    act,
    noSecrets,
    now,
    now,
    runId,
  );
}

/** Mark run `runId` canceled, saying why: the first reason given stands. */
function requestCancel(
  sql: SqlStorage,
  runId: number,
  now: number,
  why: Ci.CancelWhy,
): void {
  const by = why.kind === "asked" ? why.by : null;
  sql.exec(
    "UPDATE ci_runs SET cancel_requested = 1, version = version + 1, updated_at = ?1, " +
      "canceled_why = COALESCE(canceled_why, ?2), " +
      "canceled_by_id = CASE WHEN canceled_why IS NULL THEN ?3 ELSE canceled_by_id END, " +
      "canceled_by_owner_id = CASE WHEN canceled_why IS NULL THEN ?4 ELSE canceled_by_owner_id END, " +
      "canceled_for_run = CASE WHEN canceled_why IS NULL THEN ?5 ELSE canceled_for_run END " +
      "WHERE run_id = ?6",
    now,
    why.kind,
    by?.accountId ?? null,
    by?.ownerId ?? null,
    why.kind === "replaced" ? why.run : null,
    runId,
  );
}

export type {
  LiveJob,
  WorkflowInsert,
  RunInsert,
  RunFilter,
  JobUpdate,
  JobState,
};
/**
 * A job's log, stored: its size and when (not pruned, whatever an earlier upload's was), and the
 * job's version moved so readers see it.
 */
function setJobLog(
  sql: SqlStorage,
  jobId: number,
  bytes: number,
  now: number,
): void {
  sql.exec(
    "UPDATE ci_checks SET log_bytes = ?, log_at = ?, log_gone_at = NULL, version = version + 1, updated_at = ? " +
      "WHERE check_id = ? AND kind = 'job'",
    bytes,
    now,
    now,
    jobId,
  );
}

/**
 * Job `jobId`, carried over by a re-run from job `from`, shows `from`'s stored log: the same key
 * (log_of, the job that stored it), size and times. A log `from` never stored stays none.
 */
function carryJobLog(sql: SqlStorage, jobId: number, from: number): void {
  sql.exec(
    "UPDATE ci_checks SET (log_bytes, log_at, log_gone_at, log_of) = " +
      "(SELECT log_bytes, log_at, log_gone_at, coalesce(log_of, check_id) FROM ci_checks WHERE check_id = ?) " +
      "WHERE check_id = ? AND kind = 'job'",
    from,
    jobId,
  );
}

/** Keep whom a held run told that it waits for approval (CiDispatchOps.holdRun). */
function setApprovers(
  sql: SqlStorage,
  runId: number,
  approvers: readonly Repo.AccountId[],
): void {
  sql.exec(
    "UPDATE ci_runs SET approvers = ? WHERE run_id = ?",
    JSON.stringify(approvers),
    runId,
  );
}

/** Whom the run told that it waits for approval; none for one that never waited. */
function selectApprovers(sql: SqlStorage, runId: number): Repo.AccountId[] {
  const stored = sql
    .exec<{ readonly approvers: string | null }>(
      "SELECT approvers FROM ci_runs WHERE run_id = ?",
      runId,
    )
    .toArray()[0]?.approvers;
  const ids: unknown =
    stored === null || stored === undefined ? [] : JSON.parse(stored);
  return Array.isArray(ids) ? ids.filter((id) => typeof id === "number") : [];
}

/** The most held runs of one head a close takes back: more workflows than that ask as one line anyway. */
const WAITING_MAX = 20;

/** The runs of `headOid` that still wait for approval and told someone so, with whom they told. */
function selectWaiting(
  sql: SqlStorage,
  headOid: Repo.Oid,
): { readonly workflow: string; readonly approvers: Repo.AccountId[] }[] {
  return sql
    .exec<{ readonly runId: number; readonly workflow: string }>(
      "SELECT r.run_id AS runId, w.path AS workflow FROM ci_runs r JOIN ci_workflows w ON w.workflow_id = r.workflow_id " +
        "WHERE r.head_oid = ? AND r.conclusion = 'action_required' AND r.approvers IS NOT NULL AND r.approved_at IS NULL " +
        "ORDER BY r.run_id DESC LIMIT ?",
      headOid,
      WAITING_MAX,
    )
    .toArray()
    .map(({ runId, workflow }) => ({
      workflow,
      approvers: selectApprovers(sql, runId),
    }));
}

/** Who approved a held run, and when (CiControlOps.approve): the run's `approved`. */
function setApproved(
  sql: SqlStorage,
  runId: number,
  by: Repo.Actor,
  now: number,
): void {
  sql.exec(
    "UPDATE ci_runs SET approved_by_id = ?, approved_by_owner_id = ?, approved_at = ?, version = version + 1, updated_at = ? WHERE run_id = ?",
    by.accountId,
    by.ownerId,
    now,
    now,
    runId,
  );
}

export {
  clearAsks,
  setAsks,
  selectAct,
  selectBy,
  selectPeople,
  setApproved,
  setApprovers,
  selectApprovers,
  selectWaiting,
  RUN_WINDOW,
  setJobLog,
  carryJobLog,
  MAX_JOBS_PAGE,
  registerWorkflow,
  selectWorkflow,
  workflowAt,
  disabledPaths,
  setWorkflowState,
  countWorkflows,
  selectWorkflows,
  insertRun,
  selectRun,
  selectRuns,
  runTotal,
  selectJobs,
  countJobs,
  countJobStates,
  selectFailing,
  selectJob,
  jobLive,
  selectUnfinishedOf,
  updateJob,
  selectJobPerms,
  selectJobStates,
  updateRunState,
  selectAttemptMinutes,
  startAttempt,
  requestCancel,
};
