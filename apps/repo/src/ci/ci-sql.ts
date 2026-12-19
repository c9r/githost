// The ci aspect's checks and statuses (migrations/ci). Only this module writes them. Every write
// keeps the newest per (head, name) and per (oid, context) in ci_check_latest and ci_status_latest,
// with its rank, so every read here is an index walk of what counts, however often a check reran.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { JobPerms } from "@githost/lib/claims";
import type { Migration } from "@githost/lib/migrate";
import approvers0001 from "../../migrations/approvers/0001-approvers.sql";
import cancelWhy0001 from "../../migrations/cancel-why/0001-cancel-why.sql";
import migration0001 from "../../migrations/ci/0001-checks.sql";
import migration0002 from "../../migrations/ci/0002-runs.sql";
import migration0003 from "../../migrations/ci/0003-dispatches.sql";
import migration0004 from "../../migrations/ci/0004-registrations.sql";
import migration0005 from "../../migrations/ci/0005-job-perms.sql";
import migration0006 from "../../migrations/ci/0006-reruns.sql";
import migration0007 from "../../migrations/ci/0007-logs.sql";
import migration0008 from "../../migrations/ci/0008-run-counts.sql";
import migration0009 from "../../migrations/ci/0009-logs-zip.sql";
import migration0010 from "../../migrations/ci/0010-dispatch-attempts.sql";
import migration0011 from "../../migrations/ci/0011-log-retention.sql";
import migration0012 from "../../migrations/ci/0012-annotations.sql";
import migration0013 from "../../migrations/ci/0013-log-parts.sql";
import migration0014 from "../../migrations/ci/0014-concurrency.sql";
import migration0015 from "../../migrations/ci/0015-secrets.sql";
import migration0016 from "../../migrations/ci/0016-caches.sql";
import migration0017 from "../../migrations/ci/0017-artifacts.sql";
import migration0018 from "../../migrations/ci/0018-placeholders.sql";
import migration0019 from "../../migrations/ci/0019-dispatch-watch.sql";
import migration0020 from "../../migrations/ci/0020-group-dispatches.sql";
import migration0021 from "../../migrations/ci/0021-dispatch-commit.sql";
import migration0022 from "../../migrations/ci/0022-job-rates.sql";
import migration0023 from "../../migrations/ci/0023-default-events.sql";
import migration0024 from "../../migrations/ci/0024-workflow-asks.sql";
import migration0025 from "../../migrations/ci/0025-annotations-gone.sql";
import migration0026 from "../../migrations/ci/0026-jobs-apart.sql";
import migration0027 from "../../migrations/ci/0027-pull-target.sql";
import migration0028 from "../../migrations/ci/0028-carried-logs.sql";
import migration0029 from "../../migrations/ci/0029-job-size.sql";
import jobCause0001 from "../../migrations/job-cause/0001-job-cause.sql";
import reporterLogin0001 from "../../migrations/reporter-login/0001-reporter-login.sql";
import type * as Merge from "../merge/merge.ts";
import * as ProvenanceSql from "../provenance/provenance-sql.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Ci from "./ci.ts";
import type * as Plans from "./ci-plans.ts";

const ciMigrations: readonly Migration[] = [
  { aspect: "ci", version: 1, name: "checks", sql: migration0001 },
  { aspect: "ci", version: 2, name: "runs", sql: migration0002 },
  { aspect: "ci", version: 3, name: "dispatches", sql: migration0003 },
  { aspect: "ci", version: 4, name: "registrations", sql: migration0004 },
  { aspect: "ci", version: 5, name: "job-perms", sql: migration0005 },
  { aspect: "ci", version: 6, name: "reruns", sql: migration0006 },
  { aspect: "ci", version: 7, name: "logs", sql: migration0007 },
  { aspect: "ci", version: 8, name: "run-counts", sql: migration0008 },
  { aspect: "ci", version: 9, name: "logs-zip", sql: migration0009 },
  {
    aspect: "ci",
    version: 10,
    name: "dispatch-attempts",
    sql: migration0010,
  },
  { aspect: "ci", version: 11, name: "log-retention", sql: migration0011 },
  { aspect: "ci", version: 12, name: "annotations", sql: migration0012 },
  { aspect: "ci", version: 13, name: "log-parts", sql: migration0013 },
  { aspect: "ci", version: 14, name: "concurrency", sql: migration0014 },
  { aspect: "ci", version: 15, name: "secrets", sql: migration0015 },
  { aspect: "ci", version: 16, name: "caches", sql: migration0016 },
  { aspect: "ci", version: 17, name: "artifacts", sql: migration0017 },
  { aspect: "ci", version: 18, name: "placeholders", sql: migration0018 },
  { aspect: "ci", version: 19, name: "dispatch-watch", sql: migration0019 },
  { aspect: "ci", version: 20, name: "group-dispatches", sql: migration0020 },
  { aspect: "ci", version: 21, name: "dispatch-commit", sql: migration0021 },
  { aspect: "ci", version: 22, name: "job-rates", sql: migration0022 },
  { aspect: "ci", version: 23, name: "default-events", sql: migration0023 },
  { aspect: "ci", version: 24, name: "workflow-asks", sql: migration0024 },
  { aspect: "ci", version: 25, name: "annotations-gone", sql: migration0025 },
  { aspect: "ci", version: 26, name: "jobs-apart", sql: migration0026 },
  { aspect: "ci", version: 27, name: "pull-target", sql: migration0027 },
  { aspect: "ci", version: 28, name: "carried-logs", sql: migration0028 },
  { aspect: "ci", version: 29, name: "job-size", sql: migration0029 },
  // Columns of the tables above: each an aspect of its own, after the table it adds to.
  { aspect: "cancel-why", version: 1, name: "cancel-why", sql: cancelWhy0001 },
  {
    aspect: "reporter-login",
    version: 1,
    name: "reporter-login",
    sql: reporterLogin0001,
  },
  { aspect: "job-cause", version: 1, name: "job-cause", sql: jobCause0001 },
  { aspect: "approvers", version: 1, name: "approvers", sql: approvers0001 },
];

/** The most failing contexts besides the required ones that one read reports (GitHub's checks box). */
const MAX_FAILING = 50;
/** The most statuses a combined status carries (GitHub's 100). */
const MAX_COMBINED = 100;

/** 0 failing, 1 pending, 2 passing: the failing come first. */
type Rank = 0 | 1 | 2;

const PASSING: readonly (Ci.Conclusion | null)[] = [
  "success",
  "neutral",
  "skipped",
];

function checkRank(status: Ci.Status, conclusion: Ci.Conclusion | null): Rank {
  if (status !== "completed") return 1;
  return PASSING.includes(conclusion) ? 2 : 0;
}

function statusRank(state: Ci.StatusState): Rank {
  return state === "pending" ? 1 : state === "success" ? 2 : 0;
}

const STATE_OF: readonly Merge.CheckState["state"][] = [
  "failure",
  "pending",
  "success",
];

type CheckRow = {
  readonly checkId: number;
  readonly kind: "job" | "check";
  readonly runId: number | null;
  readonly attempt: number | null;
  readonly jobKey: string | null;
  readonly needs: string | null;
  readonly suiteId: number;
  readonly headOid: string;
  readonly headBranch: string | null;
  readonly name: string;
  readonly status: Ci.Status;
  readonly conclusion: Ci.Conclusion | null;
  readonly steps: string | null;
  readonly startedAt: number | null;
  readonly completedAt: number | null;
  readonly creatorId: number;
  readonly creatorOwnerId: number | null;
  readonly detailsUrl: string | null;
  readonly externalId: string | null;
  readonly outputTitle: string | null;
  readonly outputSummary: string | null;
  readonly outputText: string | null;
  readonly cause: Ci.Cause | null;
  readonly annotations: number;
  readonly annotationsDropped: number;
  readonly version: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly logBytes: number | null;
  readonly logAt: number | null;
  readonly logGoneAt: number | null;
  readonly annotationsAt: number | null;
  readonly annotationsGoneAt: number | null;
  readonly logParts: number;
  readonly workflowName: string | null;
  readonly runEvent: string | null;
  readonly summaryBytes: number | null;
  readonly phase: Plans.Phase | null;
  readonly tries: number | null;
  readonly startError: string | null;
  readonly held: number | null;
};

const CHECK_COLUMNS =
  "c.check_id AS checkId, c.kind AS kind, c.run_id AS runId, c.attempt AS attempt, c.job_key AS jobKey, " +
  "c.needs AS needs, c.suite_id AS suiteId, c.head_oid AS headOid, c.head_branch AS headBranch, " +
  "c.name AS name, c.status AS status, c.conclusion AS conclusion, c.steps AS steps, " +
  "c.started_at AS startedAt, c.completed_at AS completedAt, c.creator_id AS creatorId, " +
  "c.creator_owner_id AS creatorOwnerId, c.details_url AS detailsUrl, c.external_id AS externalId, " +
  "c.output_title AS outputTitle, c.output_summary AS outputSummary, c.output_text AS outputText, " +
  "c.cause AS cause, c.annotations AS annotations, c.annotations_dropped AS annotationsDropped, c.version AS version, " +
  "c.created_at AS createdAt, c.updated_at AS updatedAt, c.log_bytes AS logBytes, c.log_at AS logAt, " +
  "c.annotations_at AS annotationsAt, c.annotations_gone_at AS annotationsGoneAt, " +
  "c.log_gone_at AS logGoneAt, c.log_parts AS logParts, w.name AS workflowName, r.event AS runEvent, " +
  "(SELECT s.bytes FROM ci_summaries s WHERE s.job_id = c.check_id) AS summaryBytes, " +
  "p.phase AS phase, p.tries AS tries, p.error AS startError, " +
  "(SELECT n.held FROM ci_plans n WHERE n.run_id = p.run_id) AS held";

/**
 * A job's run and workflow, for its workflowName and runEvent (null for an app's check run), and while
 * it's queued its plan, for what it waits for.
 */
const CHECK_RUN_JOIN =
  " LEFT JOIN ci_runs r ON r.run_id = c.run_id LEFT JOIN ci_workflows w ON w.workflow_id = r.workflow_id" +
  " LEFT JOIN ci_job_plans p ON p.job_id = c.check_id AND c.status = 'queued'";

const strings = (json: string | null): string[] => {
  const v: unknown = json === null ? [] : JSON.parse(json);
  return Array.isArray(v)
    ? v.filter((x): x is string => typeof x === "string")
    : [];
};

const steps = (json: string | null): Ci.Step[] => {
  const v: unknown = json === null ? [] : JSON.parse(json);
  return Array.isArray(v) ? (v as Ci.Step[]) : [];
};

/** What a queued job's plan says it waits for: null without one, and once it runs. */
function waitOf(r: CheckRow): Ci.Wait | null {
  const on = (what: Ci.Wait["for"]): Ci.Wait => ({
    for: what,
    tries: r.tries ?? 0,
    error: r.startError,
  });
  switch (r.phase) {
    case "waiting":
      return on(r.held === 1 ? "group" : "jobs");
    case "group":
    case "place":
      return on(r.phase);
    case "starting":
      return on("start");
    case "running":
    case "stopping":
    case "over":
    case null:
      return null;
  }
}

/** A check's row as its value, its log's state under the retention `retentionMs` (retentionMs(sql)). */
function fromCheckRow(
  repoId: number,
  r: CheckRow,
  retentionMs: number,
): Ci.CheckVal {
  return {
    repoId,
    checkId: r.checkId,
    version: String(r.version),
    kind: r.kind,
    runId: r.runId,
    attempt: r.attempt,
    suiteId: r.suiteId,
    key: r.jobKey,
    needs: strings(r.needs),
    headOid: r.headOid,
    headBranch: r.headBranch,
    name: r.name,
    status: r.status,
    conclusion: r.conclusion,
    steps: steps(r.steps),
    startedAt: r.startedAt,
    completedAt: r.completedAt,
    creator: { accountId: r.creatorId, ownerId: r.creatorOwnerId },
    detailsUrl: r.detailsUrl,
    externalId: r.externalId,
    output: {
      title: r.outputTitle,
      summary: r.outputSummary,
      text: r.outputText,
      annotations: r.annotations,
      annotationsDropped: r.annotationsDropped,
    },
    cause: r.cause,
    ...liveOf(logOf(r.logAt, r.logGoneAt, retentionMs, Date.now()), r.logParts),
    annotationsExpiredAt: annotationsExpired(r, retentionMs, Date.now()),
    logParts: r.logParts,
    workflowName: r.workflowName,
    runEvent: r.runEvent,
    summaryBytes: r.summaryBytes,
    waitsFor: waitOf(r),
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

/** A day, in ms: retention is set in whole days. */
const DAY_MS = 24 * 60 * 60 * 1000;
/** The retention a repository has until it sets one (GitHub's default), in days. */
const DEFAULT_RETENTION_DAYS = 90;
/** The least retention a repository may set, in days (GitHub's). */
const MIN_RETENTION_DAYS = 1;
/** The most retention a repository may set, in days: GitHub's cap for a public repository. */
const MAX_RETENTION_DAYS = 90;
/** The default retention in ms: how long a job's stored log is kept, from when it was stored. */
const LOG_RETENTION_MS = DEFAULT_RETENTION_DAYS * DAY_MS;

/** The repository's log retention, in days: its own setting, else the default. One row. */
function selectRetentionDays(sql: SqlStorage): number {
  const row = sql
    .exec<{ days: number }>("SELECT days FROM ci_retention WHERE id = 1")
    .toArray()[0];
  return row?.days ?? DEFAULT_RETENTION_DAYS;
}

/** The repository's log retention, in ms: what every read decides expiry by. */
function retentionMs(sql: SqlStorage): number {
  return selectRetentionDays(sql) * DAY_MS;
}

/** Set the repository's log retention to `days` (the caller checked the range). */
function setRetentionDays(sql: SqlStorage, days: number): void {
  sql.exec(
    "INSERT INTO ci_retention (id, days) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET days = excluded.days",
    days,
  );
}

/** Whether an admin has allowed pull_request_target (ci_pull_target); not until one has. */
function selectPullTargetAllowed(sql: SqlStorage): boolean {
  const row = sql
    .exec<{ allowed: number }>(
      "SELECT allowed FROM ci_pull_target WHERE id = 1",
    )
    .toArray()[0];
  return row !== undefined && row.allowed !== 0;
}

function setPullTargetAllowed(sql: SqlStorage, allowed: boolean): void {
  sql.exec(
    "INSERT INTO ci_pull_target (id, allowed) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET allowed = excluded.allowed",
    allowed ? 1 : 0,
  );
}

/** A job's log as its row says: stored until it expires, or none yet. */
interface CheckLog {
  readonly log: Ci.CheckVal["log"];
  readonly logExpiresAt: number | null;
}

/**
 * A log stored at `at` (null: none), deleted from the bucket at `goneAt` (null: not yet), under the
 * retention `retentionMs` as it is now: expired once `at` plus it has passed, or once deleted (a
 * retention lengthened after the prune doesn't bring the bytes back).
 */
function logOf(
  at: number | null,
  goneAt: number | null,
  retentionMs: number,
  now: number,
): CheckLog {
  if (at === null) return { log: "none", logExpiresAt: null };
  const expires = at + retentionMs;
  if (goneAt !== null)
    return { log: "expired", logExpiresAt: Math.min(expires, goneAt) };
  return { log: expires <= now ? "expired" : "stored", logExpiresAt: expires };
}

/**
 * When a check run's annotations expired, under the retention as it is now, as its log does; null
 * while they haven't, or when it has none.
 */
function annotationsExpired(
  r: Pick<
    CheckRow,
    "annotations" | "annotationsAt" | "annotationsGoneAt" | "createdAt"
  >,
  retentionMs: number,
  now: number,
): number | null {
  if (r.annotations === 0) return null;
  const expires = (r.annotationsAt ?? r.createdAt) + retentionMs;
  const at = Math.min(expires, r.annotationsGoneAt ?? Infinity);
  return at <= now ? at : null;
}

/** Whether check run `c`'s annotations can still be read: binds the retention's cutoff. */
const ANNOTATIONS_KEPT =
  "c.annotations_gone_at IS NULL AND COALESCE(c.annotations_at, c.created_at) > ?";

/**
 * Delete expired annotations among the oldest `limit`, marking their check runs: how many went. One
 * check run holds at most MAX_PER_CHECK, and the oldest stored come first, so ones that aren't due
 * hold back those behind them for a retention at most after they last grew.
 */
function pruneAnnotations(sql: SqlStorage, now: number, limit: number): number {
  const before = now - retentionMs(sql);
  const due = sql
    .exec<{ id: number; checkId: number }>(
      "SELECT a.annotation_id AS id, a.check_id AS checkId FROM " +
        "(SELECT annotation_id, check_id FROM ci_annotations ORDER BY annotation_id LIMIT ?) a " +
        "JOIN ci_checks c ON c.check_id = a.check_id WHERE COALESCE(c.annotations_at, c.created_at) <= ?",
      limit,
      before,
    )
    .toArray();
  if (due.length === 0) return 0;
  sql.exec(
    "UPDATE ci_checks SET annotations_gone_at = ? WHERE annotations_gone_at IS NULL AND check_id IN (SELECT value FROM json_each(?))",
    now,
    JSON.stringify([...new Set(due.map((r) => r.checkId))]),
  );
  sql.exec(
    "DELETE FROM ci_annotations WHERE annotation_id IN (SELECT value FROM json_each(?))",
    JSON.stringify(due.map((r) => r.id)),
  );
  return due.length;
}

/** Whether any annotation is stored, to expire in time. */
function anyAnnotations(sql: SqlStorage): boolean {
  return (
    sql.exec("SELECT 1 FROM ci_annotations LIMIT 1").toArray().length === 1
  );
}

/** No whole log yet, but parts uploaded: the log is live (read by its parts). */
function liveOf(log: CheckLog, parts: number): CheckLog {
  return log.log === "none" && parts > 0 ? { ...log, log: "live" } : log;
}

/** The suite of `creator` at `head`: its own, made on its first check there. */
function suiteFor(
  sql: SqlStorage,
  head: Repo.Oid,
  branch: string | null,
  creator: Repo.Actor,
  now: number,
): number {
  const found = sql
    .exec<{ suiteId: number }>(
      "SELECT suite_id AS suiteId FROM ci_suites WHERE head_oid = ? AND creator_id = ? AND run_id IS NULL " +
        "ORDER BY suite_id LIMIT 1",
      head,
      creator.accountId,
    )
    .toArray()[0];
  if (found !== undefined) return found.suiteId;
  return sql
    .exec<{ suiteId: number }>(
      "INSERT INTO ci_suites (head_oid, head_branch, creator_id, creator_owner_id, created_at, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, ?) RETURNING suite_id AS suiteId",
      head,
      branch,
      creator.accountId,
      creator.ownerId,
      now,
      now,
    )
    .one().suiteId;
}

/** Keep `(oid, context)`'s newest status and its rank. */
function keepStatusLatest(
  sql: SqlStorage,
  oid: string,
  context: string,
  statusId: number,
  rank: Rank,
): void {
  sql.exec(
    "INSERT INTO ci_status_latest (oid, context, status_id, rank) VALUES (?, ?, ?, ?) " +
      "ON CONFLICT (oid, context) DO UPDATE SET status_id = excluded.status_id, rank = excluded.rank " +
      "WHERE excluded.status_id >= ci_status_latest.status_id",
    ProvenanceSql.codeOf(sql, oid),
    context,
    statusId,
    rank,
  );
}

/** Keep `(head, name)`'s newest check run and its rank, filed at the code commit `head` stands for. */
function keepCheckLatest(
  sql: SqlStorage,
  head: string,
  name: string,
  checkId: number,
  rank: Rank,
): void {
  sql.exec(
    "INSERT INTO ci_check_latest (head_oid, name, check_id, rank) VALUES (?, ?, ?, ?) " +
      "ON CONFLICT (head_oid, name) DO UPDATE SET check_id = excluded.check_id, rank = excluded.rank " +
      "WHERE excluded.check_id >= ci_check_latest.check_id",
    ProvenanceSql.codeOf(sql, head),
    name,
    checkId,
    rank,
  );
}

/** What a new check run is: its head, name and creator, and what it reports so far. */
interface CheckInsert {
  readonly kind: "job" | "check";
  readonly headOid: Repo.Oid;
  readonly headBranch: string | null;
  readonly name: string;
  readonly creator: Repo.Actor;
  readonly status: Ci.Status;
  readonly conclusion: Ci.Conclusion | null;
  readonly detailsUrl: string | null;
  readonly externalId: string | null;
  readonly startedAt: number | null;
  readonly completedAt: number | null;
  readonly output: Ci.CheckOutput | null;
  /** A workflow job's place in its run (kind `job`), or undefined for an app's check run. */
  readonly job?: JobPlace | undefined;
}

/** Where a job sits: its run's suite, the attempt it belongs to, its key and what it needs. */
interface JobPlace {
  readonly runId: number;
  readonly suiteId: number;
  readonly attempt: number;
  readonly key: string;
  readonly needs: readonly string[];
  /** Its claims' permissions as registered (lib's capPerms); null for DEFAULT_JOB_PERMS. */
  readonly perms?: JobPerms | null | undefined;
}

function insertCheck(
  sql: SqlStorage,
  repoId: number,
  c: CheckInsert,
  now: number,
): Ci.CheckVal {
  const suiteId =
    c.job?.suiteId ?? suiteFor(sql, c.headOid, c.headBranch, c.creator, now);
  const { checkId } = sql
    .exec<{ checkId: number }>(
      "INSERT INTO ci_checks (kind, run_id, attempt, job_key, needs, suite_id, head_oid, head_branch, name, " +
        "status, conclusion, started_at, completed_at, creator_id, creator_owner_id, details_url, external_id, " +
        "output_title, output_summary, output_text, perms, created_at, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING check_id AS checkId",
      c.kind,
      c.job?.runId ?? null,
      c.job?.attempt ?? null,
      c.job?.key ?? null,
      c.job === undefined ? null : JSON.stringify(c.job.needs),
      suiteId,
      c.headOid,
      c.headBranch,
      c.name,
      c.status,
      c.conclusion,
      c.startedAt,
      c.completedAt,
      c.creator.accountId,
      c.creator.ownerId,
      c.detailsUrl,
      c.externalId,
      c.output?.title ?? null,
      c.output?.summary ?? null,
      c.output?.text ?? null,
      c.job?.perms === undefined || c.job.perms === null
        ? null
        : JSON.stringify(c.job.perms),
      now,
      now,
    )
    .one();
  keepCheckLatest(
    sql,
    c.headOid,
    c.name,
    checkId,
    checkRank(c.status, c.conclusion),
  );
  sql.exec(
    "UPDATE ci_suites SET updated_at = ? WHERE suite_id = ?",
    now,
    suiteId,
  );
  const made = selectCheck(sql, repoId, checkId);
  if (made === undefined) throw new Error("check missing after insert");
  return made;
}

/**
 * Check `check` is no longer its name's newest at its head: a re-run superseded the stand-in it was
 * (`standIn`, the job key every stand-in has). The newest earlier one by its name is again, but never
 * another stand-in whose run has moved on, which would say approval is still wanted.
 */
function withdrawLatest(
  sql: SqlStorage,
  check: Ci.CheckVal,
  standIn: string,
): void {
  sql.exec(
    "DELETE FROM ci_check_latest WHERE head_oid = ? AND name = ? AND check_id = ?",
    ProvenanceSql.codeOf(sql, check.headOid),
    check.name,
    check.checkId,
  );
  const before = sql
    .exec<{
      checkId: number;
      status: Ci.Status;
      conclusion: Ci.Conclusion | null;
    }>(
      "SELECT c.check_id AS checkId, c.status, c.conclusion FROM ci_checks c LEFT JOIN ci_runs r ON r.run_id = c.run_id " +
        "WHERE c.head_oid = ? AND c.name = ? AND c.check_id < ? " +
        "AND NOT (c.job_key IS ? AND r.attempt > c.attempt) ORDER BY c.check_id DESC LIMIT 1",
      check.headOid,
      check.name,
      check.checkId,
      standIn,
    )
    .toArray()[0];
  if (before !== undefined)
    keepCheckLatest(
      sql,
      check.headOid,
      check.name,
      before.checkId,
      checkRank(before.status, before.conclusion),
    );
}

/**
 * Job `job`, which stood for a matrix, is the first of its jobs now: its key and its name, under
 * which it's the newest at its head.
 */
function renameJob(
  sql: SqlStorage,
  job: Ci.CheckVal,
  to: { readonly key: string; readonly name: string },
  now: number,
): void {
  sql.exec(
    "UPDATE ci_checks SET job_key = ?, name = ?, version = version + 1, updated_at = ? WHERE check_id = ?",
    to.key,
    to.name,
    now,
    job.checkId,
  );
  if (to.name === job.name) return;
  sql.exec(
    "DELETE FROM ci_check_latest WHERE head_oid = ? AND name = ? AND check_id = ?",
    ProvenanceSql.codeOf(sql, job.headOid),
    job.name,
    job.checkId,
  );
  // An earlier run's job by the old name is the newest by it again.
  const before = sql
    .exec<{
      checkId: number;
      status: Ci.Status;
      conclusion: Ci.Conclusion | null;
    }>(
      "SELECT check_id AS checkId, status, conclusion FROM ci_checks WHERE head_oid = ? AND name = ? " +
        "ORDER BY check_id DESC LIMIT 1",
      job.headOid,
      job.name,
    )
    .toArray()[0];
  if (before !== undefined)
    keepCheckLatest(
      sql,
      job.headOid,
      job.name,
      before.checkId,
      checkRank(before.status, before.conclusion),
    );
  keepCheckLatest(
    sql,
    job.headOid,
    to.name,
    job.checkId,
    checkRank(job.status, job.conclusion),
  );
}

/** The keys job `jobId` waits on, once a matrix among them is worked out. */
function setNeeds(
  sql: SqlStorage,
  jobId: number,
  needs: readonly string[],
  now: number,
): void {
  sql.exec(
    "UPDATE ci_checks SET needs = ?, version = version + 1, updated_at = ? WHERE check_id = ?",
    JSON.stringify(needs),
    now,
    jobId,
  );
}

function selectCheck(
  sql: SqlStorage,
  repoId: number,
  checkId: number,
): Ci.CheckVal | undefined {
  const row = sql
    .exec<CheckRow>(
      "SELECT " +
        CHECK_COLUMNS +
        " FROM ci_checks c" +
        CHECK_RUN_JOIN +
        " WHERE c.check_id = ?",
      checkId,
    )
    .toArray()[0];
  return row === undefined
    ? undefined
    : fromCheckRow(repoId, row, retentionMs(sql));
}

/** What a check run's update sets: its state, its links and its output (name and head stay). */
interface CheckUpdate {
  readonly status: Ci.Status;
  readonly conclusion: Ci.Conclusion | null;
  readonly detailsUrl: string | null;
  readonly externalId: string | null;
  readonly startedAt: number | null;
  readonly completedAt: number | null;
  readonly output: Ci.CheckOutput;
}

function updateCheck(
  sql: SqlStorage,
  repoId: number,
  before: Ci.CheckVal,
  u: CheckUpdate,
  now: number,
): Ci.CheckVal {
  sql.exec(
    "UPDATE ci_checks SET status = ?, conclusion = ?, details_url = ?, external_id = ?, started_at = ?, " +
      "completed_at = ?, output_title = ?, output_summary = ?, output_text = ?, version = version + 1, " +
      "updated_at = ? WHERE check_id = ?",
    u.status,
    u.conclusion,
    u.detailsUrl,
    u.externalId,
    u.startedAt,
    u.completedAt,
    u.output.title,
    u.output.summary,
    u.output.text,
    now,
    before.checkId,
  );
  // Its rank moves only while it's the newest at its name; an older one's update changes nothing
  // that counts.
  sql.exec(
    "UPDATE ci_check_latest SET rank = ? WHERE head_oid = ? AND name = ? AND check_id = ?",
    checkRank(u.status, u.conclusion),
    ProvenanceSql.codeOf(sql, before.headOid),
    before.name,
    before.checkId,
  );
  const after = selectCheck(sql, repoId, before.checkId);
  if (after === undefined) throw new Error("check missing after update");
  return after;
}

/** The newest check run per name at `head`, by name after `after`, at most `limit`. */
function selectChecksAt(
  sql: SqlStorage,
  repoId: number,
  head: Repo.Oid,
  after: string,
  limit: number,
  skip = 0,
): Ci.CheckVal[] {
  const retention = retentionMs(sql);
  return sql
    .exec<CheckRow>(
      "SELECT " +
        CHECK_COLUMNS +
        " FROM ci_check_latest l JOIN ci_checks c ON c.check_id = l.check_id" +
        CHECK_RUN_JOIN +
        " WHERE l.head_oid = ? AND l.name > ? ORDER BY l.name LIMIT ? OFFSET ?",
      ProvenanceSql.codeOf(sql, head),
      after,
      limit,
      skip,
    )
    .toArray()
    .map((r) => fromCheckRow(repoId, r, retention));
}

/** The newest check run named `name` at `head`, if there is one. */
function selectCheckNamed(
  sql: SqlStorage,
  repoId: number,
  head: Repo.Oid,
  name: string,
): Ci.CheckVal | undefined {
  const row = sql
    .exec<CheckRow>(
      "SELECT " +
        CHECK_COLUMNS +
        " FROM ci_check_latest l JOIN ci_checks c ON c.check_id = l.check_id" +
        CHECK_RUN_JOIN +
        " WHERE l.head_oid = ? AND l.name = ?",
      ProvenanceSql.codeOf(sql, head),
      name,
    )
    .toArray()[0];
  return row === undefined
    ? undefined
    : fromCheckRow(repoId, row, retentionMs(sql));
}

/** The most check runs a commit's count walks (countChecksAt). */
const MAX_COUNTED_CHECKS = 5000;

/**
 * How many check runs count at `head` (the newest per name), up to MAX_COUNTED_CHECKS: one walk of
 * ci_check_latest's primary key, bounded whatever the commit holds. Reported runs are capped at
 * 1000 a commit (ci-ops.ts) and a workflow's jobs by its run, so the cap isn't reached in
 * practice; past it the count says MAX_COUNTED_CHECKS.
 */
function countChecksAt(sql: SqlStorage, head: Repo.Oid): number {
  return sql
    .exec<{ n: number }>(
      "SELECT COUNT(*) AS n FROM (SELECT 1 FROM ci_check_latest WHERE head_oid = ? LIMIT ?)",
      ProvenanceSql.codeOf(sql, head),
      MAX_COUNTED_CHECKS,
    )
    .one().n;
}

/**
 * The newest check run per name at `head`, failing first, then pending, then passing, each by name,
 * after (`rank`, `name`): ci_check_latest_rank's order, so a page is one index range.
 */
function selectChecksByState(
  sql: SqlStorage,
  repoId: number,
  head: Repo.Oid,
  after: { readonly rank: number; readonly name: string } | null,
  limit: number,
): Ci.CheckVal[] {
  const rank = after?.rank ?? -1;
  const name = after?.name ?? "";
  const retention = retentionMs(sql);
  return sql
    .exec<CheckRow>(
      "SELECT " +
        CHECK_COLUMNS +
        " FROM ci_check_latest l JOIN ci_checks c ON c.check_id = l.check_id" +
        CHECK_RUN_JOIN +
        " WHERE l.head_oid = ?1 AND (l.rank > ?2 OR (l.rank = ?2 AND l.name > ?3)) " +
        "ORDER BY l.rank, l.name LIMIT ?4",
      ProvenanceSql.codeOf(sql, head),
      rank,
      name,
      limit,
    )
    .toArray()
    .map((r) => fromCheckRow(repoId, r, retention));
}

/**
 * Each of `oids`' rolled-up state (at most MAX_COMBINED commits) and its counts by rank, over its
 * newest check runs and statuses: two index ranges per commit (the `_rank` indexes lead with it),
 * and a third over the failing check runs, for how many of them were canceled.
 */
function commitStates(
  sql: SqlStorage,
  oids: readonly Repo.Oid[],
): Ci.CommitState[] {
  return oids.slice(0, MAX_COMBINED).map((oid) => {
    // Per rank (0 failing, 1 pending, 2 passing): counts over the two `_rank` index ranges.
    const byRank = new Map(
      sql
        .exec<{ rank: number; n: number }>(
          "SELECT rank, SUM(n) AS n FROM (" +
            "SELECT rank, COUNT(*) AS n FROM ci_check_latest WHERE head_oid = ?1 GROUP BY rank " +
            "UNION ALL SELECT rank, COUNT(*) AS n FROM ci_status_latest WHERE oid = ?1 GROUP BY rank" +
            ") GROUP BY rank",
          ProvenanceSql.codeOf(sql, oid),
        )
        .toArray()
        .map((r) => [r.rank, r.n] as const),
    );
    const failing = byRank.get(0) ?? 0;
    const canceled =
      failing === 0
        ? 0
        : sql
            .exec<{ n: number }>(
              "SELECT COUNT(*) AS n FROM ci_check_latest l JOIN ci_checks c ON c.check_id = l.check_id " +
                "WHERE l.head_oid = ?1 AND l.rank = 0 AND c.conclusion = 'cancelled'",
              ProvenanceSql.codeOf(sql, oid),
            )
            .one().n;
    const pending = byRank.get(1) ?? 0;
    const total = failing + pending + (byRank.get(2) ?? 0);
    const state: Ci.StatusState | null =
      total === 0
        ? null
        : failing > 0
          ? "failure"
          : pending > 0
            ? "pending"
            : "success";
    return { oid, state, total, failing, canceled, pending };
  });
}

type StatusRow = {
  readonly statusId: number;
  readonly oid: string;
  readonly context: string;
  readonly state: Ci.StatusState;
  readonly description: string | null;
  readonly targetUrl: string | null;
  readonly creatorId: number;
  readonly creatorOwnerId: number | null;
  readonly createdAt: number;
};

const STATUS_COLUMNS =
  "s.status_id AS statusId, s.oid AS oid, s.context AS context, s.state AS state, " +
  "s.description AS description, s.target_url AS targetUrl, s.creator_id AS creatorId, " +
  "s.creator_owner_id AS creatorOwnerId, s.created_at AS createdAt";

function fromStatusRow(repoId: number, r: StatusRow): Ci.StatusVal {
  return {
    repoId,
    statusId: r.statusId,
    oid: r.oid,
    context: r.context,
    state: r.state,
    description: r.description,
    targetUrl: r.targetUrl,
    creator: { accountId: r.creatorId, ownerId: r.creatorOwnerId },
    createdAt: r.createdAt,
    updatedAt: r.createdAt,
  };
}

/** What a new status is: its commit, context and state, and who posted it. */
interface StatusInsert {
  readonly oid: Repo.Oid;
  readonly context: string;
  readonly state: Ci.StatusState;
  readonly description: string | null;
  readonly targetUrl: string | null;
  readonly creator: Repo.Actor;
}

function insertStatus(
  sql: SqlStorage,
  repoId: number,
  s: StatusInsert,
  now: number,
): Ci.StatusVal {
  const row = sql
    .exec<StatusRow>(
      "INSERT INTO ci_statuses (oid, context, state, description, target_url, creator_id, creator_owner_id, " +
        "created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING status_id AS statusId, oid, context, state, " +
        "description, target_url AS targetUrl, creator_id AS creatorId, creator_owner_id AS creatorOwnerId, " +
        "created_at AS createdAt",
      s.oid,
      s.context,
      s.state,
      s.description,
      s.targetUrl,
      s.creator.accountId,
      s.creator.ownerId,
      now,
    )
    .one();
  keepStatusLatest(sql, s.oid, s.context, row.statusId, statusRank(s.state));
  return fromStatusRow(repoId, row);
}

/** The newest status per context at `oid`, by context after `after`, at most `limit`. */
function selectStatusesAt(
  sql: SqlStorage,
  repoId: number,
  oid: Repo.Oid,
  after: string,
  limit: number,
): Ci.StatusVal[] {
  return sql
    .exec<StatusRow>(
      "SELECT " +
        STATUS_COLUMNS +
        " FROM ci_status_latest l JOIN ci_statuses s ON s.status_id = l.status_id" +
        " WHERE l.oid = ? AND l.context > ? ORDER BY l.context LIMIT ?",
      ProvenanceSql.codeOf(sql, oid),
      after,
      limit,
    )
    .toArray()
    .map((r) => fromStatusRow(repoId, r));
}

function selectStatus(
  sql: SqlStorage,
  repoId: number,
  statusId: number,
): Ci.StatusVal | undefined {
  const row = sql
    .exec<StatusRow>(
      "SELECT " + STATUS_COLUMNS + " FROM ci_statuses s WHERE s.status_id = ?",
      statusId,
    )
    .toArray()[0];
  return row === undefined ? undefined : fromStatusRow(repoId, row);
}

/**
 * Every status posted at `oid`, newest first (GitHub's list), before status `before` (0: from the
 * newest), at most `limit`. One range of ci_statuses_oid, sorted: a commit holds at most
 * MAX_STATUSES_PER_COMMIT (ci-ops.ts).
 */
function selectStatusHistory(
  sql: SqlStorage,
  repoId: number,
  oid: Repo.Oid,
  before: number,
  limit: number,
  skip = 0,
): Ci.StatusVal[] {
  return sql
    .exec<StatusRow>(
      "SELECT " +
        STATUS_COLUMNS +
        " FROM ci_statuses s WHERE s.oid IN (?1, ?5) AND (?2 = 0 OR s.status_id < ?2)" +
        " ORDER BY s.status_id DESC LIMIT ?3 OFFSET ?4",
      oid,
      before,
      limit,
      skip,
      ProvenanceSql.codeOf(sql, oid),
    )
    .toArray()
    .map((r) => fromStatusRow(repoId, r));
}

/**
 * The combined status at `oid` (GitHub's): failure if any context failed or errored, else pending if
 * any is pending or none reported, else success. Its state reads the ranks, so it's right however
 * many contexts there are; its list is the first MAX_COMBINED, failing first.
 */
function combinedStatus(
  sql: SqlStorage,
  repoId: number,
  oid: Repo.Oid,
): Ci.CombinedStatus {
  const code = ProvenanceSql.codeOf(sql, oid);
  const rows = sql
    .exec<StatusRow>(
      "SELECT " +
        STATUS_COLUMNS +
        " FROM ci_status_latest l JOIN ci_statuses s ON s.status_id = l.status_id" +
        " WHERE l.oid = ? ORDER BY l.rank, l.context LIMIT ?",
      code,
      MAX_COMBINED,
    )
    .toArray();
  const statuses = rows.map((r) => fromStatusRow(repoId, r));
  const { worst, total } = sql
    .exec<{ worst: number | null; total: number }>(
      "SELECT MIN(rank) AS worst, count(*) AS total FROM ci_status_latest WHERE oid = ?",
      code,
    )
    .one();
  const state: Ci.StatusState =
    worst === 0 ? "failure" : worst === 2 ? "success" : "pending";
  const newest = statuses.reduce((n, s) => Math.max(n, s.statusId), 0);
  return { oid, state, statuses, totalCount: total, version: String(newest) };
}

/** Where a rollup page resumes: after a check run's name, or after a status's context. */
interface RollupCursor {
  readonly kind: "check" | "status";
  readonly after: string;
}

/** A rollup cursor's wire form ("c:<name>" or "s:<context>"). */
function rollupCursorText(c: RollupCursor): string {
  return (c.kind === "check" ? "c:" : "s:") + c.after;
}

/** A rollup cursor from its wire form; undefined for anything else. */
function parseRollupCursor(v: string): RollupCursor | undefined {
  if (v.startsWith("c:")) return { kind: "check", after: v.slice(2) };
  if (v.startsWith("s:")) return { kind: "status", after: v.slice(2) };
  return undefined;
}

/**
 * The rollup of `oid` (Ci.Rollup): the counts over every newest check run and status, by two
 * grouped index walks, and a page of `limit` from `cursor` (null: the first), check runs by name,
 * then statuses by context.
 */
function selectRollup(
  sql: SqlStorage,
  repoId: number,
  oid: Repo.Oid,
  cursor: RollupCursor | null,
  limit: number,
): Ci.Rollup {
  const code = ProvenanceSql.codeOf(sql, oid);
  const checkCounts = sql
    .exec<{ status: Ci.Status; conclusion: Ci.Conclusion | null; n: number }>(
      "SELECT c.status AS status, c.conclusion AS conclusion, COUNT(*) AS n FROM ci_check_latest l " +
        "JOIN ci_checks c ON c.check_id = l.check_id WHERE l.head_oid = ? " +
        "GROUP BY c.status, c.conclusion ORDER BY c.status, c.conclusion",
      code,
    )
    .toArray()
    .map((r): Ci.CheckCount => ({
      status: r.status,
      conclusion: r.conclusion,
      count: r.n,
    }));
  const statusCounts = sql
    .exec<{ state: Ci.StatusState; n: number }>(
      "SELECT s.state AS state, COUNT(*) AS n FROM ci_status_latest l " +
        "JOIN ci_statuses s ON s.status_id = l.status_id WHERE l.oid = ? " +
        "GROUP BY s.state ORDER BY s.state",
      code,
    )
    .toArray()
    .map((r): Ci.StatusCount => ({ state: r.state, count: r.n }));
  const total = (xs: readonly { readonly count: number }[]): number =>
    xs.reduce((n, x) => n + x.count, 0);
  // One more than the page, to know whether another follows.
  const checks =
    cursor === null || cursor.kind === "check"
      ? selectChecksAt(sql, repoId, oid, cursor?.after ?? "", limit + 1)
      : [];
  const room = limit + 1 - checks.length;
  const statuses =
    room > 0
      ? selectStatusesAt(
          sql,
          repoId,
          oid,
          cursor !== null && cursor.kind === "status" ? cursor.after : "",
          room,
        )
      : [];
  const pageChecks = checks.slice(0, limit);
  const pageStatuses = statuses.slice(0, limit - pageChecks.length);
  const more = checks.length + statuses.length > limit;
  const lastStatus = pageStatuses[pageStatuses.length - 1];
  const lastCheck = pageChecks[pageChecks.length - 1];
  const next: RollupCursor | null = !more
    ? null
    : lastStatus !== undefined
      ? { kind: "status", after: lastStatus.context }
      : lastCheck !== undefined
        ? { kind: "check", after: lastCheck.name }
        : null;
  return {
    oid,
    checkRunsTotal: total(checkCounts),
    statusesTotal: total(statusCounts),
    checkCounts,
    statusCounts,
    checks: pageChecks,
    statuses: pageStatuses,
    next: next === null ? null : rollupCursorText(next),
  };
}

/**
 * A context the rule wants githost's runner to produce: only a workflow job's check run of that
 * name counts, at its run's current attempt (the witnessed kind the runner made). A status or a
 * check run posted through the API doesn't: with only such a report, the context is "reported".
 * Two indexed reads.
 */
function runnerState(
  sql: SqlStorage,
  /** The commit `at` stands for: where its checks are filed. */
  head: Repo.Oid,
  /** The commit asked about: its own jobs count, whatever was posted under their name since. */
  at: Repo.Oid,
  context: string,
): Merge.CheckState["state"] {
  const job = sql
    .exec<{ status: Ci.Status; conclusion: Ci.Conclusion | null }>(
      "SELECT c.status, c.conclusion FROM ci_checks c JOIN ci_runs r " +
        "ON r.run_id = c.run_id AND r.attempt = c.attempt " +
        "WHERE (c.head_oid IN (?1, ?3) OR c.check_id = (SELECT check_id FROM ci_check_latest WHERE head_oid = ?1 AND name = ?2)) " +
        "AND c.name = ?2 AND c.kind = 'job' " +
        "ORDER BY c.check_id DESC LIMIT 1",
      head,
      context,
      at,
    )
    .toArray()[0];
  if (job !== undefined)
    return STATE_OF[checkRank(job.status, job.conclusion)] ?? "pending";
  return reportOf(sql, head, context) === undefined ? "pending" : "reported";
}

/**
 * Whoever reported `context` at `head` through the API, newest check run first, then status: their
 * login as they posted it, or null when it isn't known (a workflow's token, a row from before).
 * Undefined when nobody did. Two probes by key.
 */
function reportOf(
  sql: SqlStorage,
  head: Repo.Oid,
  context: string,
): { readonly by: string | null } | undefined {
  const row = sql
    .exec<{ by: string | null }>(
      "SELECT c.reporter_login AS by FROM ci_check_latest l JOIN ci_checks c ON c.check_id = l.check_id " +
        "WHERE l.head_oid = ?1 AND l.name = ?2 " +
        "UNION ALL SELECT s.reporter_login FROM ci_status_latest l JOIN ci_statuses s ON s.status_id = l.status_id " +
        "WHERE l.oid = ?1 AND l.context = ?2 LIMIT 1",
      head,
      context,
    )
    .toArray()[0];
  return row === undefined ? undefined : { by: row.by };
}

/** A check run or status just posted through the API was posted by `login` (reportOf reads it). */
function noteReporter(
  sql: SqlStorage,
  posted: { readonly checkId: number } | { readonly statusId: number },
  login: string,
): void {
  if ("checkId" in posted)
    sql.exec(
      "UPDATE ci_checks SET reporter_login = ? WHERE check_id = ?",
      login,
      posted.checkId,
    );
  else
    sql.exec(
      "UPDATE ci_statuses SET reporter_login = ? WHERE status_id = ?",
      login,
      posted.statusId,
    );
}

/** What reported a failing context: a check run (a job's has its run), else a status; and its URL. */
type FailingReport = {
  readonly checkId: number | null;
  readonly runId: number | null;
  readonly url: string | null;
};

/**
 * What reports `context` failing at `head`: its failing check run, then its failing status. Two
 * primary-key probes and their rows.
 */
function failingReports(
  sql: SqlStorage,
  head: Repo.Oid,
  context: string,
): FailingReport[] {
  return sql
    .exec<FailingReport>(
      "SELECT c.check_id AS checkId, c.run_id AS runId, c.details_url AS url FROM ci_check_latest l JOIN ci_checks c ON c.check_id = l.check_id " +
        "WHERE l.head_oid = ?1 AND l.name = ?2 AND l.rank = 0 " +
        "UNION ALL SELECT NULL AS checkId, NULL AS runId, s.target_url AS url FROM ci_status_latest l JOIN ci_statuses s ON s.status_id = l.status_id " +
        "WHERE l.oid = ?1 AND l.context = ?2 AND l.rank = 0",
      ProvenanceSql.codeOf(sql, head),
      context,
    )
    .toArray();
}

/** Where a failing `context` at `head` says to look (failingReports): the first URL, or null. */
function failingLink(
  sql: SqlStorage,
  head: Repo.Oid,
  context: string,
): string | null {
  const row = failingReports(sql, head, context).find(
    (r) => r.url !== null && r.url !== "",
  );
  return row?.url ?? null;
}

/** Whether githost's runner has started `head`'s jobs for some contexts yet (jobsStarted). */
interface JobsStarted {
  /** One of them, or a job of its run while it waits for those it needs, waits for a place or its group. */
  readonly waiting: boolean;
  /** When the last of those got its place; null when none has. */
  readonly placedAt: number | null;
}

/**
 * Whether githost's runner has started the jobs that report `contexts` at `head`: a merge queue's
 * check timeout runs from when a job gets its place, not while it waits for one (the payer's places
 * full) or for its concurrency group. A job that needs others hasn't started while they wait, so its
 * run's jobs count for it until it's ready. One walk of the head's checks (ci_checks_head), each joined
 * to its plan by key, and of those runs' plans (ci_job_plans_run): bounded by the jobs at one commit.
 */
function jobsStarted(
  sql: SqlStorage,
  head: Repo.Oid,
  contexts: readonly string[],
): JobsStarted {
  if (contexts.length === 0) return { waiting: false, placedAt: null };
  const row = sql
    .exec<{ waiting: number | null; placedAt: number | null }>(
      "WITH asked AS (SELECT p.job_id, p.run_id, p.phase FROM ci_checks c JOIN ci_job_plans p ON p.job_id = c.check_id " +
        "WHERE c.head_oid = ?1 AND c.kind = 'job' AND c.name IN (SELECT value FROM json_each(?2))) " +
        "SELECT MAX(phase IN ('place', 'group')) AS waiting, MAX(placed_at) AS placedAt FROM ci_job_plans " +
        "WHERE job_id IN (SELECT job_id FROM asked) OR run_id IN (SELECT run_id FROM asked WHERE phase = 'waiting')",
      ProvenanceSql.codeOf(sql, head),
      JSON.stringify(contexts),
    )
    .one();
  return { waiting: row.waiting === 1, placedAt: row.placedAt };
}

/** The commits checks `ids` were filed at, each once: one probe by key per check. */
function headsOf(sql: SqlStorage, ids: readonly number[]): Repo.Oid[] {
  if (ids.length === 0) return [];
  return sql
    .exec<{ head: string }>(
      "SELECT DISTINCT head_oid AS head FROM ci_checks WHERE check_id IN (SELECT value FROM json_each(?))",
      JSON.stringify(ids),
    )
    .toArray()
    .map((r) => r.head);
}

/**
 * The states the merge gate reads at `head`: each of `required` (as main's gate read it: passing
 * when its check run or its status passes, else pending while either runs or neither reported,
 * else failing; a context in `runner` reads runnerState), then up to MAX_FAILING other failing
 * contexts. One primary-key probe per required context (two for the runner's) and two index
 * walks: bounded by the rule's contexts, never by how many reported.
 */
function checkStates(
  sql: SqlStorage,
  head: Repo.Oid,
  required: readonly string[],
  runner: readonly string[],
): Merge.CheckState[] {
  const code = ProvenanceSql.codeOf(sql, head);
  const out: Merge.CheckState[] = [];
  const seen = new Set<string>();
  const byRunner = new Set(runner);
  for (const context of required) {
    if (seen.has(context)) continue;
    seen.add(context);
    if (byRunner.has(context)) {
      const state = runnerState(sql, code, head, context);
      out.push(
        state === "reported"
          ? {
              context,
              state,
              reportedBy: reportOf(sql, code, context)?.by ?? null,
            }
          : { context, state },
      );
      continue;
    }
    const ranks = sql
      .exec<{ rank: number }>(
        "SELECT rank FROM ci_check_latest WHERE head_oid = ?1 AND name = ?2 " +
          "UNION ALL SELECT rank FROM ci_status_latest WHERE oid = ?1 AND context = ?2",
        code,
        context,
      )
      .toArray()
      .map((r) => r.rank);
    // As main's gate read it: a passing check run or status passes the context, else one still
    // running keeps it pending; it fails only when neither passes nor runs.
    const rank = ranks.length === 0 ? 1 : Math.max(...ranks);
    out.push({ context, state: STATE_OF[rank] ?? "pending" });
  }
  const failing = sql
    .exec<{ context: string }>(
      // Failing on one side and not passing or running on the other (as a required context reads).
      "SELECT name AS context FROM ci_check_latest c WHERE head_oid = ?1 AND rank = 0 " +
        "AND NOT EXISTS (SELECT 1 FROM ci_status_latest s WHERE s.oid = ?1 AND s.context = c.name AND s.rank > 0) " +
        "UNION SELECT context FROM ci_status_latest s WHERE oid = ?1 AND rank = 0 " +
        "AND NOT EXISTS (SELECT 1 FROM ci_check_latest c WHERE c.head_oid = ?1 AND c.name = s.context AND c.rank > 0) " +
        "ORDER BY context LIMIT ?2",
      code,
      MAX_FAILING + required.length,
    )
    .toArray();
  for (const { context } of failing) {
    if (seen.has(context) || out.length >= required.length + MAX_FAILING)
      continue;
    seen.add(context);
    out.push({ context, state: "failure" });
  }
  return out;
}

/** Annotations stored per check run (main's); past it they're counted, not stored. */
const MAX_PER_CHECK = 1000;
/** A commit's annotations one read answers at most (main's, the Files tab's). */
const MAX_FOR_SHA = 500;

type AnnotationRow = {
  readonly annotationId: number;
  readonly checkId: number;
  readonly path: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly startColumn: number | null;
  readonly endColumn: number | null;
  readonly level: Ci.AnnotationLevel;
  readonly title: string | null;
  readonly message: string;
  readonly rawDetails: string | null;
};

const ANNOTATION_COLUMNS =
  "a.annotation_id AS annotationId, a.check_id AS checkId, a.path AS path, a.start_line AS startLine, " +
  "a.end_line AS endLine, a.start_column AS startColumn, a.end_column AS endColumn, a.level AS level, " +
  "a.title AS title, a.message AS message, a.raw_details AS rawDetails";

const fromAnnotationRow = (
  repoId: number,
  r: AnnotationRow,
): Ci.AnnotationVal => ({ repoId, ...r });

/** What a check run counts of its annotations: stored, and past the cap. */
type AnnotationCounts = {
  readonly annotations: number;
  readonly annotationsDropped: number;
};

/**
 * Append `list` to check run `checkId`'s annotations, inside the caller's transaction: stored up to
 * MAX_PER_CHECK, the rest counted in annotations_dropped. Its counts after.
 */
function appendAnnotations(
  sql: SqlStorage,
  checkId: number,
  list: readonly Ci.AnnotationWrite[],
  now: number,
): AnnotationCounts {
  // Its earlier ones expired: these begin again, alone. A prune that stopped partway through the
  // check run leaves some of the expired ones stored, and they go now rather than read again.
  if (list.length > 0) {
    sql.exec(
      "DELETE FROM ci_annotations WHERE check_id = ? AND EXISTS " +
        "(SELECT 1 FROM ci_checks WHERE check_id = ? AND annotations_gone_at IS NOT NULL)",
      checkId,
      checkId,
    );
    sql.exec(
      "UPDATE ci_checks SET annotations_gone_at = NULL, annotations_dropped = 0, annotations = 0 " +
        "WHERE check_id = ? AND annotations_gone_at IS NOT NULL",
      checkId,
    );
  }
  const before = sql
    .exec<AnnotationCounts>(
      "SELECT annotations, annotations_dropped AS annotationsDropped FROM ci_checks WHERE check_id = ?",
      checkId,
    )
    .one();
  if (list.length === 0) return before;
  const keep = list.slice(0, Math.max(0, MAX_PER_CHECK - before.annotations));
  for (const a of keep)
    sql.exec(
      "INSERT INTO ci_annotations (check_id, path, start_line, end_line, start_column, end_column, level, " +
        "title, message, raw_details) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      checkId,
      a.path,
      a.startLine,
      a.endLine,
      a.startColumn ?? null,
      a.endColumn ?? null,
      a.level,
      a.title ?? null,
      a.message,
      a.rawDetails ?? null,
    );
  return sql
    .exec<AnnotationCounts>(
      "UPDATE ci_checks SET annotations = annotations + ?, annotations_dropped = annotations_dropped + ?, " +
        "annotations_at = CASE WHEN ? > 0 THEN ? ELSE annotations_at END " +
        "WHERE check_id = ? RETURNING annotations, annotations_dropped AS annotationsDropped",
      keep.length,
      list.length - keep.length,
      keep.length,
      now,
      checkId,
    )
    .one();
}

/** Check run `checkId`'s stored annotations after `after`, in the order they were made, at most `limit`. */
function selectAnnotations(
  sql: SqlStorage,
  repoId: number,
  checkId: number,
  after: number,
  limit: number,
  skip = 0,
): Ci.AnnotationVal[] {
  return sql
    .exec<AnnotationRow>(
      "SELECT " +
        ANNOTATION_COLUMNS +
        " FROM ci_annotations a WHERE a.check_id = ? AND a.annotation_id > ? ORDER BY a.annotation_id LIMIT ? OFFSET ?",
      checkId,
      after,
      limit,
      skip,
    )
    .toArray()
    .map((r) => fromAnnotationRow(repoId, r));
}

type CommitAnnotationRow = AnnotationRow & {
  readonly checkName: string;
  readonly kind: "job" | "check";
  readonly runId: number | null;
  readonly conclusion: Ci.Conclusion | null;
};

/**
 * The annotations of `oid`'s newest check run per name (ci_check_latest), only `path`'s when given:
 * at most MAX_FOR_SHA, walked by name and then as made (ci_check_latest's key, then
 * ci_annotations_check or ci_annotations_path, so the LIMIT stops the walk), answered by path and
 * line. The counts are summed over the same newest check runs' rows. Expired ones are in neither.
 */
function selectCommitAnnotations(
  sql: SqlStorage,
  repoId: number,
  oid: Repo.Oid,
  path: string | undefined,
): Ci.CommitAnnotations {
  const code = ProvenanceSql.codeOf(sql, oid);
  const kept = Date.now() - retentionMs(sql);
  const rows = sql
    .exec<CommitAnnotationRow>(
      "SELECT " +
        ANNOTATION_COLUMNS +
        ", c.name AS checkName, c.kind AS kind, c.run_id AS runId, c.conclusion AS conclusion " +
        "FROM ci_check_latest l JOIN ci_checks c ON c.check_id = l.check_id " +
        "JOIN ci_annotations a ON a.check_id = l.check_id " +
        "WHERE l.head_oid = ? AND " +
        ANNOTATIONS_KEPT +
        (path === undefined ? "" : " AND a.path = ?") +
        " ORDER BY l.name, a.annotation_id LIMIT ?",
      ...(path === undefined ? [code, kept] : [code, kept, path]),
      MAX_FOR_SHA,
    )
    .toArray();
  const { total, dropped } = sql
    .exec<{ total: number; dropped: number }>(
      "SELECT COALESCE(SUM(c.annotations), 0) AS total, COALESCE(SUM(c.annotations_dropped), 0) AS dropped " +
        "FROM ci_check_latest l JOIN ci_checks c ON c.check_id = l.check_id WHERE l.head_oid = ? AND " +
        ANNOTATIONS_KEPT,
      code,
      kept,
    )
    .one();
  const items = rows
    .map(
      ({ checkName, kind, runId, conclusion, ...a }): Ci.CommitAnnotation => ({
        ...fromAnnotationRow(repoId, a),
        checkName,
        kind,
        runId,
        conclusion,
      }),
    )
    .sort((x, y) =>
      x.path !== y.path
        ? x.path < y.path
          ? -1
          : 1
        : x.startLine !== y.startLine
          ? x.startLine - y.startLine
          : x.annotationId - y.annotationId,
    );
  return { oid, items, total, dropped };
}

export type {
  AnnotationCounts,
  CheckInsert,
  CheckUpdate,
  StatusInsert,
  CheckRow,
  JobPlace,
  JobsStarted,
  RollupCursor,
};
/**
 * A suite's conclusion from its checks', GitHub's precedence: the first of these any check
 * concluded, else success (a suite of skipped and neutral checks reads success, as GitHub's does
 * once one passed; one of skipped checks only reads skipped).
 */
const SUITE_PRECEDENCE: readonly Ci.Conclusion[] = [
  "action_required",
  "startup_failure",
  "cancelled",
  "timed_out",
  "failure",
  "stale",
];

type SuiteRow = {
  readonly suiteId: number;
  readonly headOid: string;
  readonly headBranch: string | null;
  readonly creatorId: number;
  readonly creatorOwnerId: number | null;
  readonly runId: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly checks: number;
  readonly open: number;
  readonly running: number;
  readonly conclusions: string | null;
};

function fromSuiteRow(repoId: number, r: SuiteRow): Ci.SuiteVal {
  const seen = new Set(
    (r.conclusions ?? "").split(",").filter((c) => c !== ""),
  );
  const status: Ci.Status =
    r.checks === 0 || r.open > 0
      ? r.running > 0
        ? "in_progress"
        : "queued"
      : "completed";
  const conclusion: Ci.Conclusion | null =
    status !== "completed"
      ? null
      : (SUITE_PRECEDENCE.find((c) => seen.has(c)) ??
        (seen.has("success") || seen.has("neutral")
          ? "success"
          : seen.has("skipped")
            ? "skipped"
            : "neutral"));
  return {
    repoId,
    suiteId: r.suiteId,
    headOid: r.headOid,
    headBranch: r.headBranch,
    creator: { accountId: r.creatorId, ownerId: r.creatorOwnerId },
    runId: r.runId,
    status,
    conclusion,
    checks: r.checks,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

/**
 * A suite's columns and its checks' counts, the newest per name only (ci_check_latest), as GitHub's
 * latest_check_runs_count: one group over ci_checks_suite's range per suite.
 */
const SUITE_SELECT =
  "SELECT s.suite_id AS suiteId, s.head_oid AS headOid, s.head_branch AS headBranch, " +
  "s.creator_id AS creatorId, s.creator_owner_id AS creatorOwnerId, s.run_id AS runId, " +
  "s.created_at AS createdAt, s.updated_at AS updatedAt, COUNT(c.check_id) AS checks, " +
  "COALESCE(SUM(c.status != 'completed'), 0) AS open, COALESCE(SUM(c.status = 'in_progress'), 0) AS running, " +
  "group_concat(DISTINCT c.conclusion) AS conclusions " +
  "FROM ci_suites s LEFT JOIN (ci_checks c JOIN ci_check_latest l ON l.check_id = c.check_id) " +
  "ON c.suite_id = s.suite_id ";

/** Suite `suiteId`, with its status, conclusion and check count from its checks; undefined if none. */
function selectSuite(
  sql: SqlStorage,
  repoId: number,
  suiteId: number,
): Ci.SuiteVal | undefined {
  const row = sql
    .exec<SuiteRow>(
      SUITE_SELECT + "WHERE s.suite_id = ? GROUP BY s.suite_id",
      suiteId,
    )
    .toArray()[0];
  return row === undefined ? undefined : fromSuiteRow(repoId, row);
}

/** Most suites one commit's read answers (GitHub's page). */
const MAX_COMMIT_SUITES = 100;

/** The suites at commit `oid`, oldest first, at most MAX_COMMIT_SUITES (ci_suites_head's range). */
function selectCommitSuites(
  sql: SqlStorage,
  repoId: number,
  oid: Repo.Oid,
): Ci.SuiteVal[] {
  return sql
    .exec<SuiteRow>(
      SUITE_SELECT +
        "WHERE s.head_oid IN (?, ?) GROUP BY s.suite_id ORDER BY s.suite_id LIMIT ?",
      oid,
      ProvenanceSql.codeOf(sql, oid),
      MAX_COMMIT_SUITES,
    )
    .toArray()
    .map((r) => fromSuiteRow(repoId, r));
}

/** Most check runs one page of a suite's answers (GitHub's page). */
const MAX_SUITE_CHECKS_PAGE = 100;

/**
 * Suite `suiteId`'s check runs after check `after`, oldest first: every one (`latest` false), or only
 * those that count at their commit, the newest per name (ci_check_latest, as the suite's count is
 * taken). One walk of ci_checks_suite's range, each row checked on ci_check_latest's key.
 */
function selectSuiteChecks(
  sql: SqlStorage,
  repoId: number,
  suiteId: number,
  latest: boolean,
  after: number,
  limit: number,
  skip = 0,
): Ci.CheckVal[] {
  const retention = retentionMs(sql);
  return sql
    .exec<CheckRow>(
      "SELECT " +
        CHECK_COLUMNS +
        " FROM ci_checks c" +
        CHECK_RUN_JOIN +
        " WHERE c.suite_id = ? AND c.check_id > ?" +
        (latest
          ? " AND EXISTS (SELECT 1 FROM ci_check_latest l WHERE l.head_oid = " +
            ProvenanceSql.codeSql("c.head_oid") +
            " AND l.name = c.name AND l.check_id = c.check_id)"
          : "") +
        " ORDER BY c.check_id LIMIT ? OFFSET ?",
      suiteId,
      after,
      limit,
      skip,
    )
    .toArray()
    .map((r) => fromCheckRow(repoId, r, retention));
}

/** How many check runs suite `suiteId` holds, up to MAX_COUNTED_CHECKS: one walk of ci_checks_suite. */
function countSuiteChecks(sql: SqlStorage, suiteId: number): number {
  return sql
    .exec<{ n: number }>(
      "SELECT COUNT(*) AS n FROM (SELECT 1 FROM ci_checks WHERE suite_id = ? LIMIT ?)",
      suiteId,
      MAX_COUNTED_CHECKS,
    )
    .one().n;
}

/**
 * What counts at each commit, built again from the check runs and statuses a restore brought: an
 * export leaves ci_check_latest and ci_status_latest out as derived. Into empty tables.
 */
function rebuildLatest(sql: SqlStorage): void {
  // MAX's row gives the other columns, which SQLite promises for a lone MAX.
  for (const c of sql
    .exec<{
      head: string;
      name: string;
      checkId: number;
      status: Ci.Status;
      conclusion: Ci.Conclusion | null;
    }>(
      "SELECT head_oid AS head, name, MAX(check_id) AS checkId, status, conclusion FROM ci_checks GROUP BY head_oid, name",
    )
    // Read whole first: a cursor isn't written under.
    .toArray())
    keepCheckLatest(
      sql,
      c.head,
      c.name,
      c.checkId,
      checkRank(c.status, c.conclusion),
    );
  for (const s of sql
    .exec<{
      oid: string;
      context: string;
      statusId: number;
      state: Ci.StatusState;
    }>(
      "SELECT oid, context, MAX(status_id) AS statusId, state FROM ci_statuses GROUP BY oid, context",
    )
    .toArray())
    keepStatusLatest(sql, s.oid, s.context, s.statusId, statusRank(s.state));
}

export {
  rebuildLatest,
  countSuiteChecks,
  failingLink,
  failingReports,
  selectCommitSuites,
  selectSuiteChecks,
  MAX_SUITE_CHECKS_PAGE,
  selectSuite,
  MAX_COMMIT_SUITES,
  DAY_MS,
  DEFAULT_RETENTION_DAYS,
  MIN_RETENTION_DAYS,
  MAX_RETENTION_DAYS,
  LOG_RETENTION_MS,
  logOf,
  retentionMs,
  selectRetentionDays,
  setRetentionDays,
  selectPullTargetAllowed,
  setPullTargetAllowed,
  CHECK_COLUMNS,
  CHECK_RUN_JOIN,
  fromCheckRow,
  ciMigrations as migrations,
  MAX_FAILING,
  checkRank,
  insertCheck,
  renameJob,
  withdrawLatest,
  selectCheck,
  setNeeds,
  updateCheck,
  selectChecksAt,
  selectCheckNamed,
  selectChecksByState,
  countChecksAt,
  MAX_COUNTED_CHECKS,
  commitStates,
  MAX_COMBINED,
  insertStatus,
  selectStatus,
  selectStatusHistory,
  selectStatusesAt,
  combinedStatus,
  checkStates,
  noteReporter,
  jobsStarted,
  headsOf,
  parseRollupCursor,
  selectRollup,
  MAX_PER_CHECK,
  MAX_FOR_SHA,
  appendAnnotations,
  pruneAnnotations,
  anyAnnotations,
  selectAnnotations,
  selectCommitAnnotations,
};
