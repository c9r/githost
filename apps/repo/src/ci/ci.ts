// The ci aspect's types: workflows, runs, jobs, check runs and suites, commit statuses, artifacts
// and caches. Its tables are listed in design/repo.md. Repo's own shapes: GitHub's `*_url`,
// `node_id` and REST fields are built from these by @githost/github-shapes.
import type { GrantScope, LogsZipJob } from "@githost/engine/contract";
import type * as Repo from "../repo/repo.ts";

type CiStatus =
  | "queued"
  | "in_progress"
  | "completed"
  | "waiting"
  | "requested"
  | "pending";

type CiConclusion =
  | "success"
  | "failure"
  | "neutral"
  | "cancelled"
  | "skipped"
  | "timed_out"
  | "action_required"
  | "stale"
  | "startup_failure";

/**
 * Why a job ended when its steps didn't decide it: rows of the one causes table (MECHANISMS.md §7),
 * named with agent runs' (projects/platform/plans/agent-life.md). Here until packages/lib/src/causes.ts
 * holds the table (ci-jobs-ops.ts CAUSES lists them). Each implies `failure`, except stop-unconfirmed, `cancelled`.
 */
type CiCause =
  | "machine-stuck"
  | "machine-lost"
  | "never-taken"
  | "no-machine"
  | "stop-unconfirmed";

interface WorkflowRef extends Repo.Ref {
  readonly workflowId: number;
}

/** A workflow on, or why it is off: by hand, its repository idle for 60 days, or brought by a fork (GitHub's). */
type WorkflowState =
  | "active"
  | "disabled_manually"
  | "disabled_inactivity"
  | "disabled_fork";

interface WorkflowVal extends WorkflowRef {
  /** `.githost/workflows/ci.yml` (or `.github/workflows/…`). */
  readonly path: string;
  readonly name: string;
  readonly state: WorkflowState;
  /** Whether anything its `on:` asks for on the default branch starts it. */
  readonly canStart: boolean;
  /** What it asks for there that starts nothing here: `release`, `pull_request: labeled`. */
  readonly unsupportedEvents: readonly string[];
  readonly createdAt: Repo.Millis;
  readonly updatedAt: Repo.Millis;
}

/** Where a run's dispatch to a runner stands, while it isn't running yet. */
interface CiDispatchState {
  readonly state: "pending" | "sent" | "refused" | "failed";
  readonly tries: number;
  readonly nextAt: Repo.Millis | null;
  readonly error: string | null;
}

/**
 * Why a run was canceled: someone asked (`by`, null for a workflow's token), a newer run of its
 * concurrency group took its place (`run`), or the merge group it ran for went.
 */
type CiCancelWhy =
  | { readonly kind: "asked"; readonly by: Repo.Actor | null }
  | { readonly kind: "replaced"; readonly run: number }
  | { readonly kind: "group" };

/** Who approved a run that needed approval (a first-time contributor's pull), and when. */
interface CiApproval {
  readonly by: Repo.Actor;
  readonly at: Repo.Millis;
}

interface RunRef extends Repo.Ref {
  readonly runId: number;
}

interface RunVal extends RunRef, Repo.Versioned {
  readonly workflowId: number;
  readonly workflowPath: string;
  readonly workflowName: string;
  /** Its workflow's state now: a run of a workflow that's off can't be re-run. */
  readonly workflowState: WorkflowState;
  readonly runNumber: number;
  readonly attempt: number;
  /** A pull's title or the head commit's subject, when known. */
  readonly title: string | null;
  /** What triggered it: push, pull_request, workflow_dispatch, merge_group, schedule… (open). */
  readonly event: string;
  readonly headOid: Repo.Oid;
  readonly headBranch: string | null;
  readonly actor: Repo.Actor;
  readonly triggeringActor: Repo.Actor;
  readonly status: CiStatus;
  readonly conclusion: CiConclusion | null;
  readonly suiteId: number;
  readonly cancelRequested: boolean;
  /** Why it was canceled, where githost recorded it (runs canceled since it began to). */
  readonly canceled: CiCancelWhy | null;
  readonly approved: CiApproval | null;
  /** Why its latest attempt's jobs get no secrets and a read-only token; null when they have both. */
  readonly noSecrets: string | null;
  readonly dispatch: CiDispatchState | null;
  /** The pulls whose head this run is for (numbers). */
  readonly pulls: readonly number[];
  readonly createdAt: Repo.Millis;
  readonly updatedAt: Repo.Millis;
  readonly startedAt: Repo.Millis;
}

interface CiStep {
  readonly number: number;
  readonly name: string;
  readonly status: CiStatus;
  readonly conclusion: CiConclusion | null;
  readonly startedAt: Repo.Millis | null;
  readonly completedAt: Repo.Millis | null;
}

/** A check run's output: what it reports beside its conclusion. */
interface CheckOutput {
  readonly title: string | null;
  readonly summary: string | null;
  readonly text: string | null;
  readonly annotations: number;
  /** Annotations counted past the stored cap. */
  readonly annotationsDropped: number;
}

/**
 * A check run. A workflow's job is a check run of kind `job`, with its run, attempt and steps; an
 * app's or agent's check run is of kind `check`.
 */
interface CheckRef extends Repo.Ref {
  readonly checkId: number;
}

/**
 * What a queued job waits for: the `jobs` it needs, its (or its run's) concurrency `group`, a `place`
 * among the jobs its owner's account may run at once, or the `start` of its machine, which githost has
 * asked for and asks for again: `tries` failed so far, the last of them saying `error`.
 */
interface CiWait {
  readonly for: "jobs" | "group" | "place" | "start";
  readonly tries: number;
  readonly error: string | null;
}

interface CheckVal extends CheckRef, Repo.Versioned {
  readonly kind: "job" | "check";
  readonly runId: number | null;
  readonly attempt: number | null;
  readonly suiteId: number;
  /** A job's key in its workflow (`jobs.<key>`), null for a check. */
  readonly key: string | null;
  /** The keys of the jobs this job waits on; [] for a check. */
  readonly needs: readonly string[];
  readonly headOid: Repo.Oid;
  readonly headBranch: string | null;
  readonly name: string;
  readonly status: CiStatus;
  readonly conclusion: CiConclusion | null;
  readonly steps: readonly CiStep[];
  readonly startedAt: Repo.Millis | null;
  readonly completedAt: Repo.Millis | null;
  readonly creator: Repo.Actor;
  readonly detailsUrl: string | null;
  readonly externalId: string | null;
  readonly output: CheckOutput;
  /** Why it ended, when not by its steps; its output says it in words. Null otherwise, and for a check. */
  readonly cause: CiCause | null;
  /** The job's log: stored whole, live (parts uploaded while it runs, no whole log yet), expired, or none. */
  readonly log: "live" | "stored" | "expired" | "none";
  /** How many live parts the runner uploaded (one past the highest seq): GET /ci/jobs/:id/log/live pages them. */
  readonly logParts: number;
  /** When a stored log expires (the retention rule), else null. Its bytes are read under a grant. */
  readonly logExpiresAt: Repo.Millis | null;
  /** When its annotations expired with the log; null while they haven't, or when it has none. */
  readonly annotationsExpiredAt: Repo.Millis | null;
  readonly workflowName: string | null;
  readonly runEvent: string | null;
  readonly summaryBytes: number | null;
  /** What a queued job waits for; null once it runs, and for a check run. */
  readonly waitsFor: CiWait | null;
  readonly createdAt: Repo.Millis;
  readonly updatedAt: Repo.Millis;
}

interface SuiteVal extends Repo.Ref {
  readonly suiteId: number;
  readonly headOid: Repo.Oid;
  readonly headBranch: string | null;
  readonly creator: Repo.Actor;
  readonly runId: number | null;
  readonly status: CiStatus;
  readonly conclusion: CiConclusion | null;
  readonly checks: number;
  readonly createdAt: Repo.Millis;
  readonly updatedAt: Repo.Millis;
}

type StatusState = "error" | "failure" | "pending" | "success";

interface StatusVal extends Repo.Ref {
  readonly statusId: number;
  readonly oid: Repo.Oid;
  readonly context: string;
  readonly state: StatusState;
  readonly description: string | null;
  readonly targetUrl: string | null;
  readonly creator: Repo.Actor;
  readonly createdAt: Repo.Millis;
  readonly updatedAt: Repo.Millis;
}

/** The combined status of a commit: the latest per context, and their sum. */
interface CombinedStatus extends Repo.Versioned {
  readonly oid: Repo.Oid;
  readonly state: StatusState;
  /** The newest per context, failing first, at most MAX_COMBINED of them. */
  readonly statuses: readonly StatusVal[];
  /** Every context reported at the commit: more than `statuses` holds past MAX_COMBINED. */
  readonly totalCount: number;
}

/**
 * A commit's rolled-up state over its newest check run per name and newest status per context:
 * failure when any fails, pending when any is pending, success when all pass, null when nothing
 * reported (GET /ci/states, a commit list's marks).
 */
interface CommitState {
  readonly oid: Repo.Oid;
  readonly state: StatusState | null;
  /** How many contexts reported (newest check run per name, newest status per context). */
  readonly total: number;
  readonly failing: number;
  /** Of the failing, how many are check runs that were canceled: a page may say "canceled" for a
   *  commit whose only failing checks are those, while the state stays GitHub's failure. */
  readonly canceled: number;
  readonly pending: number;
}

interface ArtifactVal extends Repo.Ref {
  readonly artifactId: number;
  readonly runId: number;
  readonly attempt: number;
  readonly jobId: number;
  readonly name: string;
  readonly bytes: number;
  readonly digest: string | null;
  readonly state: "uploading" | "ready" | "expired";
  readonly createdAt: Repo.Millis;
  readonly updatedAt: Repo.Millis;
  readonly expiresAt: Repo.Millis;
  /** Its run's head commit and branch (GitHub's workflow_run.head_sha and head_branch). */
  readonly headOid: Repo.Oid | null;
  readonly headBranch: string | null;
}

/** POST /ci/running/:jobId/artifacts's body: GitHub's upload-artifact inputs. */
interface ArtifactStart {
  readonly name: string;
  readonly bytes: number;
  readonly digest: string | null;
  /** Days; undefined: the repository's retention. */
  readonly retentionDays: number | undefined;
  readonly overwrite: boolean;
}

/** An artifact upload reserved: its id, its run, its R2 key, its expiry and the part size. */
interface ArtifactStarted {
  readonly artifactId: number;
  readonly runId: number;
  readonly key: string;
  readonly expiresAt: Repo.Millis;
  readonly partSize: number;
}

/** An open artifact upload, as RepoService resumes it: its R2 key and multipart upload id. */
interface ArtifactUpload {
  readonly key: string;
  readonly uploadId: string;
}

interface CacheVal extends Repo.Ref {
  readonly cacheId: number;
  readonly key: string;
  readonly version: string;
  readonly ref: string;
  readonly bytes: number;
  readonly createdAt: Repo.Millis;
  readonly lastAccessedAt: Repo.Millis;
}

/** POST /ci/checks and PATCH /ci/checks/:id. */
interface CheckWrite {
  readonly name?: string | undefined;
  readonly headOid?: Repo.Oid | undefined;
  readonly status?: CiStatus | undefined;
  readonly conclusion?: CiConclusion | undefined;
  readonly detailsUrl?: string | undefined;
  readonly externalId?: string | undefined;
  readonly startedAt?: Repo.Millis | undefined;
  readonly completedAt?: Repo.Millis | undefined;
  readonly output?: CheckOutputWrite | undefined;
}

interface CheckOutputWrite {
  readonly title?: string | undefined;
  readonly summary?: string | undefined;
  readonly text?: string | undefined;
  /** At most 50 a write, appended to those the check run has (CiOps.annotationsOf). */
  readonly annotations?: readonly AnnotationWrite[] | undefined;
}

type CiAnnotationLevel = "notice" | "warning" | "failure";

/**
 * One check-run annotation as a write carries it (GitHub's `output.annotations[]`): a range of lines
 * of a file, and columns only on one line.
 */
interface AnnotationWrite {
  readonly path: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly startColumn?: number | undefined;
  readonly endColumn?: number | undefined;
  readonly level: CiAnnotationLevel;
  readonly title?: string | undefined;
  readonly message: string;
  readonly rawDetails?: string | undefined;
}

interface AnnotationRef extends CheckRef {
  readonly annotationId: number;
}

/** A stored annotation of a check run, in the order its writes made them. */
interface AnnotationVal extends AnnotationRef {
  readonly path: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly startColumn: number | null;
  readonly endColumn: number | null;
  readonly level: CiAnnotationLevel;
  readonly title: string | null;
  readonly message: string;
  readonly rawDetails: string | null;
}

/**
 * GET /ci/checks/:id/annotations: a page of a check run's stored annotations, with its commit (a
 * file's link is at it), how many it stores and how many it counted past the cap.
 */
interface CiCheckAnnotations extends Repo.Page<AnnotationVal> {
  readonly headOid: Repo.Oid;
  readonly total: number;
  readonly dropped: number;
}

/** A commit's annotation, with the check run it's from. */
interface CiCommitAnnotation extends AnnotationVal {
  readonly checkName: string;
  readonly kind: "job" | "check";
  readonly runId: number | null;
  readonly conclusion: CiConclusion | null;
}

/**
 * GET /ci/commits/:oid/annotations: the annotations of the commit's newest check run per name, by
 * path and line, at most MAX_FOR_SHA. `total` is what those check runs store (every path), `dropped`
 * what they counted past the cap.
 */
interface CiCommitAnnotations {
  readonly oid: Repo.Oid;
  readonly items: readonly CiCommitAnnotation[];
  readonly total: number;
  readonly dropped: number;
}

/** GET /ci/commits/:oid/annotations' filter: one file's only. */
interface CiCommitAnnotationQuery {
  readonly path?: string | undefined;
}

/** POST /ci/statuses/:oid. */
interface StatusCreate {
  readonly state: StatusState;
  readonly context?: string | undefined;
  readonly description?: string | undefined;
  readonly targetUrl?: string | undefined;
}

/** GET /ci/runs' filters and page. `status` is a status or a conclusion, as GitHub's. */
interface RunQuery extends Repo.PageParams {
  readonly workflowId?: number | undefined;
  readonly branch?: string | undefined;
  readonly event?: string | undefined;
  readonly status?: CiStatus | CiConclusion | undefined;
  readonly headOid?: Repo.Oid | undefined;
  /** The account that started the run (GitHub's `actor`, by id here; the fronts resolve a login). */
  readonly actorId?: number | undefined;
}

/** A page of runs, and how many match: null with two filters or more, which no total is kept for. */
interface CiRunsPage extends Repo.Page<RunVal> {
  readonly total: number | null;
}

/** A page of the repository's workflows, and how many it has. */
interface CiWorkflowsPage extends Repo.Page<WorkflowVal> {
  readonly total: number;
}

/** A page of a check suite's check runs, and how many the filter holds. */
interface CiSuiteChecks extends Repo.Page<CheckVal> {
  readonly total: number;
}

/** A page of a run's jobs at one attempt, and how many it has (at most 256). */
interface CiJobsPage extends Repo.Page<CheckVal> {
  readonly total: number;
  /** Every job of the attempt by how it stands, whichever page this is. */
  readonly states: {
    readonly failed: number;
    readonly canceled: number;
    readonly running: number;
    /** Not started yet: queued, or waiting for something. */
    readonly waiting: number;
  };
  /** The attempt's failed jobs, in order, at most 20 of `states.failed`. */
  readonly failing: readonly {
    readonly checkId: number;
    readonly name: string;
  }[];
}

/** What the runner reports of one job. Times are milliseconds since the epoch. */
interface CiJobReport {
  readonly status: CiStatus;
  /** Completed only; a completed job with none failed. */
  readonly conclusion?: CiConclusion | undefined;
  readonly startedAt?: Repo.Millis | undefined;
  readonly completedAt?: Repo.Millis | undefined;
  /** The job's steps so far, whole: each report replaces the last. */
  readonly steps?: readonly CiStep[] | undefined;
  /** Annotations its workflow commands made since the last report, at most 50 a report. */
  readonly annotations?: readonly AnnotationWrite[] | undefined;
  /** Its `outputs:`, in the report that ends it, for the jobs that need it. */
  readonly outputs?: { readonly [name: string]: string } | undefined;
  /** With a conclusion the runner reached for a reason of its own (its work stuck): why. */
  readonly cause?: CiCause | undefined;
}

/** What the runner hears back: stop, or carry on. */
interface CiJobAnswer {
  readonly cancel: boolean;
}

/**
 * What the runner gets to upload a job's log (POST /ci/running/:jobId/log): a `log` grant
 * that writes only `key` (`ci/<repo>/logs/<job id>`), for about ten minutes, and the most bytes the
 * engine stores. RepoService's log upload (ci-service.ts) hands it to EngineService's /logs/put with the bytes.
 */
interface CiLogUpload {
  readonly grant: string;
  readonly scope: GrantScope;
  readonly key: string;
  readonly maxBytes: number;
}

/**
 * A stored log's download plan (GET /ci/jobs/:id/log/plan, for RepoService only): a `log` grant
 * that reads only `key`, and the log's size. RepoService takes the bytes from the engine with it.
 */
interface CiLogDownload {
  readonly grant: string;
  readonly scope: GrantScope;
  readonly key: string;
  readonly size: number;
}

/**
 * The repository's log retention (GET/PUT /ci/retention; GitHub's artifact-and-log-retention):
 * `days` a log or logs ZIP is kept after it's stored, and the most it may be set to.
 */
interface CiLogRetention {
  readonly days: number;
  readonly maxDays: number;
}

/** PUT /ci/retention's body: the retention to set, in days. */
interface CiLogRetentionSet {
  readonly days: number;
}

/**
 * Whether pull_request_target runs (GET/PUT /ci/pull-target): `allowed` as an admin set it, `held`
 * when its runs are held for want of it (a public repository's), and the default branch's workflow
 * files that ask for it, which run as the repository's own for anyone's pull once it's allowed.
 */
interface CiPullTarget {
  readonly allowed: boolean;
  readonly held: boolean;
  readonly workflows: readonly string[];
}

/** PUT /ci/pull-target's body. */
interface CiPullTargetSet {
  readonly allowed: boolean;
}

/** The runner's word that a job's log is stored, with the size the engine answered. */
interface CiLogStored {
  readonly bytes: number;
}

/**
 * A page of a running job's live log (GET /ci/jobs/:id/log/live?after=): parts [after, next) as one
 * text, at most LIVE_PAGE of them. `complete`: the whole log is stored and every part was read, so
 * the reader has it all. main's shape, in camelCase.
 */
interface CiLiveLog {
  readonly jobId: number;
  readonly status: CiStatus;
  readonly complete: boolean;
  readonly parts: number;
  readonly next: number;
  readonly text: string;
}

/**
 * A range of a job's log (GET /ci/jobs/:id/log?from=): its text from byte `from`, cut at a
 * character, and where the next range starts (null: this one reached the end). `size` is the
 * whole log's, in bytes.
 */
interface CiLogPage {
  readonly text: string;
  readonly from: number;
  readonly next: number | null;
  readonly size: number;
}

/**
 * A run attempt's logs ZIP, built (CiLogsOps.claimRunLogs): its key in the engine's bucket
 * (`ci/<repo>/logs-zip/<run>/<attempt>`, never rewritten) and its size. RepoService serves it.
 */
interface CiRunLogsBuilt {
  readonly state: "built";
  readonly runId: number;
  readonly attempt: number;
  readonly key: string;
  readonly bytes: number;
}

/** Another download is building the attempt's ZIP: ask again in `retryAfter` seconds. */
interface CiRunLogsBuilding {
  readonly state: "building";
  readonly runId: number;
  readonly attempt: number;
  readonly retryAfter: number;
}

/**
 * This download took the attempt's mark and builds the ZIP: a `log` grant whose scope is exactly
 * `key` and the jobs' log keys, for EngineDomain's /logs/zip, and the `token` that settles the mark
 * (built or released). Only the caller that took it gets the token.
 */
interface CiRunLogsBuild {
  readonly state: "build";
  readonly runId: number;
  readonly attempt: number;
  readonly key: string;
  readonly token: string;
  readonly grant: string;
  readonly scope: GrantScope;
  readonly jobs: readonly LogsZipJob[];
}

/** POST /ci/runs/:id[/attempts/:attempt]/logs/claim's answer: built, building, or build it. */
type CiRunLogs = CiRunLogsBuilt | CiRunLogsBuilding | CiRunLogsBuild;

/** A taken mark settled: the ZIP built, `bytes` long (…/logs/built), or let go (…/logs/release). */
interface CiRunLogsSettle {
  readonly token: string;
  readonly bytes: number;
}

/** How many of a commit's newest check runs (one per name) stand at a status and conclusion. */
interface CiCheckCount {
  readonly status: CiStatus;
  readonly conclusion: CiConclusion | null;
  readonly count: number;
}

/** How many of a commit's newest statuses (one per context) stand at a state. */
interface CiStatusCount {
  readonly state: StatusState;
  readonly count: number;
}

/**
 * GET /ci/commits/:oid/rollup: a commit's checks rolled up. The totals and counts are over every
 * newest check run per name and newest status per context; the page is check runs by name after
 * the cursor, then statuses by context, `limit` in all. `next` is "c:<name>" (after a check run's
 * name) or "s:<context>" (after a status's context), null at the end.
 */
interface CiRollup {
  readonly oid: Repo.Oid;
  readonly checkRunsTotal: number;
  readonly statusesTotal: number;
  readonly checkCounts: readonly CiCheckCount[];
  readonly statusCounts: readonly CiStatusCount[];
  readonly checks: readonly CheckVal[];
  readonly statuses: readonly StatusVal[];
  readonly next: string | null;
}

/** A re-run asked for (POST …/rerun): the run, the attempt it will be, and the dispatch that carries it. */
interface CiRerun {
  readonly runId: number;
  readonly attempt: number;
  readonly dispatchId: string;
}

/** POST /ci/workflows/dispatches' body: the workflow (id, file name or path), the ref, the inputs. */
interface CiWorkflowDispatchAsk {
  readonly workflow: string;
  readonly ref: string;
  readonly inputs: { readonly [key: string]: string | number | boolean };
}

/** PUT /ci/workflows/enabled's body: the workflow (id, file name or path), on or off. */
interface CiWorkflowEnable {
  readonly workflow: string;
  readonly enabled: boolean;
}

/** A workflow_dispatch taken: its dispatch, and the workflow, ref and commit it runs. */
interface CiWorkflowDispatched {
  readonly dispatchId: string;
  readonly workflow: string;
  readonly ref: string;
  readonly sha: string;
}

export type {
  CiCancelWhy as CancelWhy,
  CiWait as Wait,
  WorkflowState,
  CiWorkflowDispatchAsk as WorkflowDispatchAsk,
  CiWorkflowDispatched as WorkflowDispatched,
  CiWorkflowEnable as WorkflowEnable,
  CiCheckCount as CheckCount,
  CiStatusCount as StatusCount,
  CiRollup as Rollup,
  CiSuiteChecks as SuiteChecks,
  CiWorkflowsPage as WorkflowsPage,
  CiRerun as Rerun,
  CiStatus as Status,
  CiConclusion as Conclusion,
  CiCause as Cause,
  WorkflowRef,
  WorkflowVal,
  CiDispatchState as DispatchState,
  CiApproval as Approval,
  CheckOutputWrite,
  CiAnnotationLevel as AnnotationLevel,
  AnnotationWrite,
  AnnotationRef,
  AnnotationVal,
  CiCheckAnnotations as CheckAnnotations,
  CiCommitAnnotation as CommitAnnotation,
  CiCommitAnnotations as CommitAnnotations,
  CiCommitAnnotationQuery as CommitAnnotationQuery,
  RunRef,
  RunVal,
  CiStep as Step,
  CheckOutput,
  CheckRef,
  CheckVal,
  SuiteVal,
  StatusState,
  StatusVal,
  CombinedStatus,
  CommitState,
  ArtifactVal,
  ArtifactStart,
  ArtifactStarted,
  ArtifactUpload,
  CacheVal,
  CheckWrite,
  StatusCreate,
  RunQuery,
  CiRunsPage as RunsPage,
  CiJobsPage as JobsPage,
  CiJobReport as JobReport,
  CiJobAnswer as JobAnswer,
  CiLogUpload as LogUpload,
  CiLogStored as LogStored,
  CiLogRetention as LogRetention,
  CiLogRetentionSet as LogRetentionSet,
  CiPullTarget as PullTarget,
  CiPullTargetSet as PullTargetSet,
  CiLogPage as LogPage,
  CiLiveLog as LiveLog,
  CiLogDownload as LogDownload,
  CiRunLogs as RunLogs,
  CiRunLogsBuilt as RunLogsBuilt,
  CiRunLogsBuilding as RunLogsBuilding,
  CiRunLogsBuild as RunLogsBuild,
  CiRunLogsSettle as RunLogsSettle,
};

// --- Actions secrets and variables (ci-secrets-ops.ts; GitHub's actions/secrets, actions/variables) ---

/** A secret as the API shows it: its name and dates, never its value. */
export interface SecretVal {
  readonly name: string;
  readonly createdAt: Repo.Millis;
  readonly updatedAt: Repo.Millis;
}

export interface Secrets {
  readonly totalCount: number;
  readonly secrets: readonly SecretVal[];
}

/** A secret's new value: in clear, or sealed to the repository's public key (`key_id` its id). */
export type SecretPut =
  | { readonly value: string }
  | { readonly encrypted: string; readonly keyId: string };

/** The repository's sealed-box public key (GitHub's actions/secrets/public-key), base64. */
export interface SecretsKey {
  readonly keyId: string;
  readonly key: string;
}

/** The key pair as stored: its private key sealed. */
export interface SecretsKeyRow {
  readonly keyId: string;
  readonly publicKey: string;
  readonly privateKey: string;
}

/** A configuration variable: readable by readers, not masked. */
export interface VariableVal {
  readonly name: string;
  readonly value: string;
  readonly createdAt: Repo.Millis;
  readonly updatedAt: Repo.Millis;
}

export interface Variables {
  readonly totalCount: number;
  readonly variables: readonly VariableVal[];
}

/** A variable's create ({name, value}) or update (either, a `name` renaming it). */
export interface VariableWrite {
  readonly name?: string | undefined;
  readonly value?: string | undefined;
}

// --- The dependency cache (ci-caches-ops.ts; actions/cache and GitHub's actions/caches) ---

/** A lookup's answer: the entry found, if any (`exact`: by the key itself, not a restore prefix). */
export interface CacheLookup {
  readonly hit: {
    readonly id: number;
    readonly key: string;
    readonly scope: string;
    readonly size: number;
    readonly exact: boolean;
  } | null;
}

/** An entry as RepoService reads or writes it: its R2 key and its size. */
export interface CacheObject {
  readonly id: number;
  readonly key: string;
  readonly size: number;
}

/** A reservation: the entry's id and R2 key, its scope, and the parts it may send. */
export interface CacheReserved {
  readonly cacheId: number;
  readonly key: string;
  readonly scope: string;
  readonly maxParts: number;
  readonly partSize: number;
}

/** A part RepoService may upload: the upload it belongs to. */
export interface CachePart {
  readonly key: string;
  readonly uploadId: string;
  readonly maxParts: number;
}

/** A completed upload: ready at its size, or `remove` (what arrived isn't what was reserved). */
export type CacheDone =
  | { readonly id: number; readonly size: number }
  | { readonly id: number; readonly remove: true; readonly error: string };

/** An entry as GitHub's actions/caches lists it. */
export interface CacheEntry {
  readonly id: number;
  readonly ref: string;
  readonly key: string;
  readonly version: string;
  readonly sizeInBytes: number;
  readonly createdAt: Repo.Millis;
  readonly lastAccessedAt: Repo.Millis;
}

export interface Caches {
  readonly totalCount: number;
  readonly caches: readonly CacheEntry[];
}

/** A delete's entries, and how many matching are left for another call. */
export interface CachesDeleted {
  readonly deleted: readonly CacheEntry[];
  readonly remaining: number;
}

export interface CacheUsage {
  readonly activeCachesSizeInBytes: number;
  readonly activeCachesCount: number;
}

/** The repository's cache cap (GitHub's usage policy), in bytes. */
export interface CachePolicy {
  readonly maxBytes: number;
}
