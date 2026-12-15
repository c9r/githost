// A job's log (program design/ci.md, "Logs"). The runner uploads it whole when the job ends, under a
// `log` grant this Domain mints for that one key; RepoService's log upload (ci-service.ts)
// carries the bytes to EngineService, then records here the size the engine answered. A read takes one
// bounded range from the engine at a time, cut at a character, and names where the next starts, so
// a long log reads in pieces and no request holds more than LOG_RANGE_BYTES of it.
//
// The bytes live in the engine's bucket at `ci/<repo>/logs/<job id>`, outside the packs collection
// lists and deletes. When a log expires (the repository's retention after it was stored, as the
// retention is now: CiSql.retentionMs) the read says so, and ci/prune (ci-retention-ops.ts) deletes
// its bytes, armed here when a log or ZIP is stored. A deleted repository's logs aren't its to
// delete: they stay in R2 until a lifecycle rule on `ci/` takes them.
//
// A run attempt's logs as one ZIP (GitHub's run logs download) are built on demand by the engine's
// Container, which alone reads per job, and kept at `ci/<repo>/logs-zip/<run>/<attempt>`. This
// Domain is the serialization point: each attempt has a mark (ci-logs-sql.ts), and the first
// download of a complete attempt takes it and builds; one arriving meanwhile is told to come back
// (claimRunLogs), and one past a dead build's timeout takes the mark over. RepoService drives it:
// claim, the engine's build, then built (or release), each one call here.
import type { Granted } from "@githost/engine/contract";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { storageKey } from "../git/git-fetch.ts";
import { mintPacksGrant, REQUEST_GRANT_MS } from "../repo/mint.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Ci from "./ci.ts";
import type * as Dispatch from "./ci-dispatch.ts";
import * as CiDispatchSql from "./ci-dispatch-sql.ts";
import * as CiLogsSql from "./ci-logs-sql.ts";
import * as CiRunsSql from "./ci-runs-sql.ts";
import * as CiSql from "./ci-sql.ts";

/** Most bytes a job's log stores: the engine's own cap (apps/engine logs.ts MAX_LOG). */
const LOG_MAX_BYTES = 64 * 1024 * 1024;
/** Most bytes one read takes from the engine: its range cap (apps/engine logs.ts MAX_LOG_RANGE). */
const LOG_RANGE_BYTES = 1024 * 1024;

/** Most bytes of one live part: the engine's cap (apps/engine logs.ts MAX_LOG_PART, main's). */
const LOG_PART_MAX_BYTES = 1024 * 1024;
/**
 * Most live parts a job's log has: what one EngineService /logs/delete takes, so ci/drop-parts deletes
 * them all in one call. A runner sends a part every few seconds at most, or when it has a MiB.
 */
const MAX_LOG_PARTS = 1000;
/** Most parts one live read takes: one engine call of that many R2 gets (apps/engine LIVE_PAGE, main's). */
const LIVE_PAGE = 6;
/**
 * How long a job's parts stay after its whole log is stored: a reader tailing them (the job page
 * polls every few seconds) reads to the end before ci/drop-parts deletes them.
 */
const PARTS_KEPT_MS = 10 * 60_000;

/**
 * How long a building mark holds before another download may take it over: past any build's time
 * (256 logs of at most 64 MiB, read and deflated in one pass), so only a build that died is retaken.
 */
const BUILD_TIMEOUT_MS = 15 * 60_000;

/**
 * What a download that finds the ZIP building is told: come back in this many seconds. A build
 * of an attempt's logs takes seconds, and answering 202 now, rather than holding the download
 * until the build ends, keeps every request a fixed number of calls: waiting here would be a call
 * to this Domain per look, as many as the build takes.
 */
const BUILDING_RETRY_S = 5;

const notFound = (jobId: number, what = "job"): never => {
  throw new HttpError({
    status: 404,
    type: "not-found",
    message: what + " " + String(jobId) + " not found",
  });
};

/** The least time between two ci/prune steps, unless a step found a full batch or the setting changed. */
const PRUNE_EVERY_MS = 24 * 60 * 60 * 1000;

/** Queue ci/prune for `due` unless one is queued for no later. */
function armPruneAt(sql: Repo.Context["sql"], due: number): void {
  if (CiLogsSql.armPrune(sql, due))
    QueueSql.enqueue(
      sql,
      { type: "ci/prune" },
      { priority: Queue.PRIORITY_BACKGROUND, scheduled: due },
    );
}

/**
 * Queue ci/prune for when the oldest kept log or ZIP expires under the retention as it is now, no
 * sooner than `earliest`, unless one is queued for no later; nothing while none is kept. Two index
 * reads, inside the caller's transaction.
 */
function armPrune(sql: Repo.Context["sql"], earliest: number): void {
  const oldest = CiLogsSql.selectOldestKept(sql);
  if (oldest === null) return;
  armPruneAt(sql, Math.max(oldest + CiSql.retentionMs(sql), earliest));
}

/** A job's log key in the engine's bucket. */
function logKey(repoId: number, jobId: number): string {
  return "ci/" + storageKey(repoId) + "/logs/" + String(jobId);
}

/** A job's live log part's key: `ci/<repo>/logs/<job id>/parts/<seq>`. */
function partKey(repoId: number, jobId: number, seq: number): string {
  return logKey(repoId, jobId) + "/parts/" + String(seq);
}

/** A `log` grant over `keys` of this repository: one that writes them, or one that only reads them. */
async function keysGrant(
  context: Repo.Context,
  keys: readonly string[],
  write: boolean,
): Promise<Granted> {
  const repo = storageKey(context.entity.repoId);
  const scope = { read: [repo], keys: [...keys], forget: [] };
  const grant = await mintPacksGrant(context.env.SERVICE_KEYS, {
    purpose: "log",
    for: null,
    repo,
    write: write ? repo : null,
    scope,
    rid: crypto.randomUUID(),
    ttlMs: REQUEST_GRANT_MS,
  });
  return { grant, scope };
}

/** A `log` grant over one job's log: one that writes it, or one that only reads it. */
async function logGrant(
  context: Repo.Context,
  jobId: number,
  write: boolean,
): Promise<Granted & { readonly key: string }> {
  const repo = storageKey(context.entity.repoId);
  const key = logKey(context.entity.repoId, jobId);
  const scope = { read: [repo], keys: [key], forget: [] };
  const grant = await mintPacksGrant(context.env.SERVICE_KEYS, {
    purpose: "log",
    for: null,
    repo,
    write: write ? repo : null,
    scope,
    rid: crypto.randomUUID(),
    ttlMs: REQUEST_GRANT_MS,
  });
  return { grant, scope, key };
}

/** The job `jobId`, if the dispatch's claims reach it: one of its own run attempts' jobs, else 403. */
function dispatchJob(
  context: Repo.Context,
  ref: Dispatch.Ref,
  jobId: number,
): Ci.CheckVal {
  const { sql } = context;
  const job =
    CiRunsSql.selectJob(sql, context.entity.repoId, jobId) ?? notFound(jobId);
  // Its own run attempts' jobs only: a superseded attempt's runner can't upload the next one's logs.
  if (
    job.runId === null ||
    job.attempt === null ||
    !CiDispatchSql.registeredRun(sql, ref, job.runId, job.attempt)
  )
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "job " + String(jobId) + " isn't this dispatch's",
    });
  return job;
}

/**
 * The job `jobId`, if its log may be written now: the dispatch's own (dispatchJob), of its run's
 * current attempt (a re-run supersedes it), and, for a new upload or a live part, with no whole log
 * stored yet (live parts may come first). Else
 * 409, main's {cancel: true}: the runner stores nothing.
 */
function writableLogJob(
  context: Repo.Context,
  ref: Dispatch.Ref,
  jobId: number,
  upload: boolean,
): Ci.CheckVal {
  const job = dispatchJob(context, ref, jobId);
  const run =
    job.runId === null
      ? undefined
      : CiRunsSql.selectRun(context.sql, context.entity.repoId, job.runId);
  const superseded = run === undefined || run.attempt !== job.attempt;
  // Live parts don't count: the whole log follows them.
  const stored = job.log === "stored" || job.log === "expired";
  if (superseded || (upload && stored))
    throw new HttpError({
      status: 409,
      type: "conflict",
      message: superseded
        ? "job " + String(jobId) + "'s run attempt has been superseded"
        : "job " + String(jobId) + " has its log already",
    });
  return job;
}

/** POST /ci/dispatches/:id/jobs/:jobId/log: the grant the runner uploads the job's log under. */
async function logUpload(
  access: Repo.ContextAccess,
  ref: Dispatch.Ref,
  jobId: number,
): Promise<Ci.LogUpload> {
  writableLogJob(access.context, ref, jobId, true);
  const { grant, scope, key } = await logGrant(access.context, jobId, true);
  return { grant, scope, key, maxBytes: LOG_MAX_BYTES };
}

/**
 * POST /ci/dispatches/:id/jobs/:jobId/log/parts/:seq: the grant the runner uploads live part `seq`
 * under, while the job has no whole log (writableLogJob's 409 otherwise). The part is counted first
 * (log_parts, one past the highest seq), so a reader names it at once; a put that then fails leaves
 * a part that reads as "", as main's did. 422 for a seq at or past MAX_LOG_PARTS: the runner sends
 * the rest with the whole log.
 */
async function logPartUpload(
  access: Repo.ContextAccess,
  ref: Dispatch.Ref,
  jobId: number,
  seq: number,
): Promise<Ci.LogUpload> {
  const { context } = access;
  if (seq >= MAX_LOG_PARTS)
    throw new HttpError({
      status: 422,
      type: "invalid",
      message:
        "a job's log has at most " +
        String(MAX_LOG_PARTS) +
        " live parts; send the rest with the whole log",
    });
  context.storage.transactionSync(() => {
    writableLogJob(context, ref, jobId, true);
    CiLogsSql.notePart(context.sql, jobId, seq);
  });
  const key = partKey(context.entity.repoId, jobId, seq);
  const granted = await keysGrant(context, [key], true);
  return { ...granted, key, maxBytes: LOG_PART_MAX_BYTES };
}

/** The runner's word that a job's log is stored: `bytes` long, at most the engine's cap. */
function parseLogStored(body: unknown): Ci.LogStored {
  const bytes: unknown =
    typeof body === "object" && body !== null
      ? Reflect.get(body, "bytes")
      : undefined;
  if (
    typeof bytes !== "number" ||
    !Number.isSafeInteger(bytes) ||
    bytes < 0 ||
    bytes > LOG_MAX_BYTES
  )
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "bytes is a log's size, 0 to " + String(LOG_MAX_BYTES),
    });
  return { bytes };
}

/** POST /ci/dispatches/:id/jobs/:jobId/log/stored: the log recorded, and the job as it now reads. */
function logStored(
  access: Repo.ContextAccess,
  ref: Dispatch.Ref,
  jobId: number,
  stored: Ci.LogStored,
  now: number,
): Ci.CheckVal {
  const { context } = access;
  return context.storage.transactionSync(() => {
    const job = writableLogJob(context, ref, jobId, false);
    CiRunsSql.setJobLog(context.sql, jobId, stored.bytes, now);
    armPrune(context.sql, now + PRUNE_EVERY_MS);
    // The whole log replaces its live parts: deleted once a reader tailing them has had time to finish.
    if (job.logParts > 0)
      QueueSql.enqueue<DropPartsMessage>(
        context.sql,
        { type: "ci/drop-parts", jobId, parts: job.logParts },
        {
          priority: Queue.PRIORITY_BACKGROUND,
          scheduled: now + PARTS_KEPT_MS,
        },
      );
    return (
      CiRunsSql.selectJob(context.sql, context.entity.repoId, jobId) ??
      notFound(jobId)
    );
  });
}

/**
 * The bytes of `bytes` up to the last whole character: a range that ends inside a UTF-8 sequence
 * stops before it, so the next range starts at that character. A range of one broken character
 * (never one the engine stored whole) is kept as it is, so a read always moves on.
 */
function wholeCharacters(bytes: Uint8Array): number {
  const n = bytes.byteLength;
  // A sequence is at most 4 bytes: look back over at most 3 continuation bytes for its lead.
  for (let i = n - 1; i >= Math.max(0, n - 4); i--) {
    const b = bytes[i] ?? 0;
    if ((b & 0xc0) === 0x80) continue;
    const len =
      b < 0x80 ? 1 : b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : b >= 0xc0 ? 2 : 1;
    return i + len <= n ? n : i > 0 ? i : n;
  }
  return n;
}

/** A job's stored log, as its row says: its size, or 404 while there's none and 410 once expired. */
function storedLog(
  context: Repo.Context,
  jobId: number,
  now: number,
): { readonly size: number } {
  const row = context.sql
    .exec<{ bytes: number | null; at: number | null; goneAt: number | null }>(
      "SELECT log_bytes AS bytes, log_at AS at, log_gone_at AS goneAt FROM ci_checks WHERE check_id = ? AND kind = 'job'",
      jobId,
    )
    .toArray()[0];
  if (row === undefined) return notFound(jobId);
  const state = CiSql.logOf(
    row.at,
    row.goneAt,
    CiSql.retentionMs(context.sql),
    now,
  );
  if (state.log === "none" || row.bytes === null)
    return notFound(jobId, "the log of job");
  if (state.log === "expired")
    throw new HttpError({
      status: 410,
      type: "expired",
      message: "job " + String(jobId) + "'s log has expired",
    });
  return { size: row.bytes };
}

/**
 * GET /ci/jobs/:id/log/plan: what RepoService downloads a stored log with, a grant that reads only
 * its key, and its size. 404 while there's none; 410 once expired. No engine call here.
 */
async function downloadPlan(
  access: Repo.ContextAccess,
  jobId: number,
  now: number,
): Promise<Ci.LogDownload> {
  const { size } = storedLog(access.context, jobId, now);
  const { grant, scope, key } = await logGrant(access.context, jobId, false);
  return { grant, scope, key, size };
}

/**
 * GET /ci/jobs/:id/log?from=: one range of a job's stored log, from byte `from` (0 by default), at
 * most LOG_RANGE_BYTES of it, in one engine call. 404 while the job has no log; 410 once it expired;
 * 416 for `from` past its end.
 */
async function readLog(
  access: Repo.ContextAccess,
  jobId: number,
  from: number,
  now: number,
): Promise<Ci.LogPage> {
  const { context } = access;
  const { size } = storedLog(context, jobId, now);
  if (from > size)
    throw new HttpError({
      status: 416,
      type: "range",
      message: "job " + String(jobId) + "'s log has " + String(size) + " bytes",
    });
  if (from === size) return { text: "", from, next: null, size };
  const length = Math.min(LOG_RANGE_BYTES, size - from);
  const granted = await logGrant(context, jobId, false);
  const got = await context.ports.engine.logRange(
    { grant: granted.grant, scope: granted.scope },
    granted.key,
    from,
    length,
  );
  const end = from + got.bytes.byteLength;
  const whole =
    end < got.size ? wholeCharacters(got.bytes) : got.bytes.byteLength;
  const text = new TextDecoder().decode(got.bytes.subarray(0, whole));
  const at = from + whole;
  return {
    text,
    from,
    next: at < got.size && whole > 0 ? at : null,
    size: got.size,
  };
}

/**
 * GET /ci/jobs/:id/log/live?after=: a running job's live log from part `after`, at most LIVE_PAGE
 * parts as one text, in one engine call (none when there's nothing to read). The caller's read was
 * checked by the route. 410 once its log expired; a job with no parts reads as an empty page.
 */
async function liveLog(
  access: Repo.ContextAccess,
  jobId: number,
  after: number,
): Promise<Ci.LiveLog> {
  const { context } = access;
  const job =
    CiRunsSql.selectJob(context.sql, context.entity.repoId, jobId) ??
    notFound(jobId);
  if (job.log === "expired")
    throw new HttpError({
      status: 410,
      type: "expired",
      message: "job " + String(jobId) + "'s log has expired",
    });
  const to = Math.min(job.logParts, after + LIVE_PAGE);
  const keys: string[] = [];
  for (let seq = after; seq < to; seq++)
    keys.push(partKey(context.entity.repoId, jobId, seq));
  let text = "";
  if (keys.length > 0) {
    const granted = await keysGrant(context, keys, false);
    text = (await context.ports.engine.logParts(granted, keys)).join("");
  }
  const next = Math.max(after, to);
  return {
    jobId,
    status: job.status,
    complete: job.log === "stored" && next >= job.logParts,
    parts: job.logParts,
    next,
    text,
  };
}

/** ci/drop-parts: a job's live parts, deleted once its whole log replaced them (logStored). */
interface DropPartsMessage {
  readonly type: "ci/drop-parts";
  readonly jobId: number;
  readonly parts: number;
}

/**
 * ci/drop-parts' receiver: the job's parts [0, parts) deleted in one EngineService /logs/delete
 * (parts is at most MAX_LOG_PARTS, what one delete takes). A failure is logged and left: the parts
 * are the whole log's copy, and a lifecycle rule on `ci/` takes what's left (as a deleted
 * repository's logs).
 */
async function dropParts(
  context: Repo.Context,
  message: DropPartsMessage,
): Promise<void> {
  const n = Math.min(message.parts, MAX_LOG_PARTS);
  if (n <= 0) return;
  const keys = Array.from({ length: n }, (_, seq) =>
    partKey(context.entity.repoId, message.jobId, seq),
  );
  try {
    const granted = await keysGrant(context, keys, true);
    await context.ports.engine.deleteLogs(granted, keys);
  } catch (error) {
    console.error(
      "ci/drop-parts failed; the parts stay for the bucket's lifecycle rule:",
      error instanceof Error ? error.message : String(error),
    );
  }
}

/** A run attempt's ZIP key in the engine's bucket. */
function logsZipKey(repoId: number, runId: number, attempt: number): string {
  return (
    "ci/" +
    storageKey(repoId) +
    "/logs-zip/" +
    String(runId) +
    "/" +
    String(attempt)
  );
}

const noAttempt = (runId: number, attempt: number): never => {
  throw new HttpError({
    status: 404,
    type: "not-found",
    message:
      "attempt " +
      String(attempt) +
      " of workflow run " +
      String(runId) +
      " not found",
  });
};

/**
 * The attempt `attempt` of run `runId` (undefined: its latest), complete: every one of its jobs
 * finished. 404 for a run or an attempt that isn't, and for one still going or with no jobs, as
 * GitHub answers until the logs are there to download.
 */
function completeAttempt(
  context: Repo.Context,
  runId: number,
  attempt: number | undefined,
): { readonly attempt: number; readonly jobs: CiLogsSql.ZipJobRow[] } {
  const run = CiRunsSql.selectRun(context.sql, context.entity.repoId, runId);
  const at = attempt ?? run?.attempt ?? 1;
  if (run === undefined || at < 1 || at > run.attempt)
    return noAttempt(runId, at);
  const jobs = CiLogsSql.selectZipJobs(context.sql, runId, at);
  if (jobs.length === 0 || jobs.some((j) => j.status !== "completed"))
    return noAttempt(runId, at);
  return { attempt: at, jobs };
}

/**
 * POST /ci/runs/:id[/attempts/:attempt]/logs/claim: where the attempt's logs ZIP stands, for a
 * download. Built: its key and size (410 once its logs' retention has passed). Building, and not
 * past BUILD_TIMEOUT_MS: come back in BUILDING_RETRY_S. Otherwise this download takes the mark and
 * gets what the build needs: the jobs whose logs are stored, and a `log` grant naming exactly
 * their keys and the ZIP's. 404 until the attempt is complete; 404 when none of its jobs has a log,
 * 410 when they all expired. No engine call here: the mint is local crypto, and the mark's check
 * and take are one synchronous step.
 */
async function claimRunLogs(
  access: Repo.ContextAccess,
  runId: number,
  attempt: number | undefined,
  now: number,
): Promise<Ci.RunLogs> {
  const { context } = access;
  const { sql } = context;
  const done = completeAttempt(context, runId, attempt);
  const at = done.attempt;
  const key = logsZipKey(context.entity.repoId, runId, at);
  const mark = CiLogsSql.selectMark(sql, runId, at);
  const retention = CiSql.retentionMs(sql);
  if (mark?.state === "built") {
    if (CiSql.logOf(mark.builtAt, null, retention, now).log === "expired")
      throw new HttpError({
        status: 410,
        type: "expired",
        message: "the logs of workflow run " + String(runId) + " have expired",
      });
    return { state: "built", runId, attempt: at, key, bytes: mark.bytes };
  }
  if (mark !== undefined && now - mark.startedAt < BUILD_TIMEOUT_MS)
    return {
      state: "building",
      runId,
      attempt: at,
      retryAfter: BUILDING_RETRY_S,
    };
  const stored = done.jobs.filter(
    (j) =>
      j.logBytes !== null &&
      CiSql.logOf(j.logAt, j.logGoneAt, retention, now).log === "stored",
  );
  if (stored.length === 0)
    throw done.jobs.some((j) => j.logAt !== null)
      ? new HttpError({
          status: 410,
          type: "expired",
          message:
            "the logs of workflow run " + String(runId) + " have expired",
        })
      : new HttpError({
          status: 404,
          type: "not-found",
          message: "workflow run " + String(runId) + " has no logs",
        });
  // Taken before the grant's mint, the only await: nothing between the check and the take.
  const token = crypto.randomUUID();
  CiLogsSql.takeMark(sql, runId, at, token, now);
  const jobs = stored.map((j) => ({
    key: logKey(context.entity.repoId, j.jobId),
    name: j.name,
    at: j.completedAt ?? j.logAt ?? now,
  }));
  const repo = storageKey(context.entity.repoId);
  const scope = {
    read: [repo],
    keys: [...jobs.map((j) => j.key), key],
    forget: [],
  };
  let grant: string;
  try {
    grant = await mintPacksGrant(context.env.SERVICE_KEYS, {
      purpose: "log",
      for: null,
      repo,
      write: repo,
      scope,
      rid: crypto.randomUUID(),
      ttlMs: REQUEST_GRANT_MS,
    });
  } catch (e) {
    // No build will run under this mark: the next download takes it at once.
    CiLogsSql.releaseMark(sql, runId, at, token);
    throw e;
  }
  return { state: "build", runId, attempt: at, key, token, grant, scope, jobs };
}

/** A settle's body: the token that took the mark, and for a built ZIP its size. */
function parseRunLogsSettle(body: unknown, built: boolean): Ci.RunLogsSettle {
  const field = (name: string): unknown =>
    typeof body === "object" && body !== null
      ? Reflect.get(body, name)
      : undefined;
  const token = field("token");
  const bytes = built ? field("bytes") : 0;
  if (
    typeof token !== "string" ||
    token === "" ||
    typeof bytes !== "number" ||
    !Number.isSafeInteger(bytes) ||
    bytes < 0
  )
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: built
        ? "{token, bytes} settle a built ZIP"
        : "{token} releases a mark",
    });
  return { token, bytes };
}

/**
 * POST /ci/runs/:id/attempts/:attempt/logs/built {token, bytes}: the ZIP the token's build wrote,
 * marked built. A token that no longer holds the mark (its build was taken over as dead) changes
 * nothing: the ZIP's key is the attempt's either way, and the build that holds the mark settles
 * it. The ZIP as built, for the download to serve.
 */
function builtRunLogs(
  access: Repo.ContextAccess,
  runId: number,
  attempt: number,
  settle: Ci.RunLogsSettle,
  now: number,
): Ci.RunLogsBuilt {
  const { context } = access;
  completeAttempt(context, runId, attempt);
  context.storage.transactionSync(() => {
    if (
      CiLogsSql.settleBuilt(
        context.sql,
        runId,
        attempt,
        settle.token,
        settle.bytes,
        now,
      )
    )
      armPrune(context.sql, now + PRUNE_EVERY_MS);
  });
  return {
    state: "built",
    runId,
    attempt,
    key: logsZipKey(context.entity.repoId, runId, attempt),
    bytes: settle.bytes,
  };
}

/**
 * POST /ci/runs/:id/attempts/:attempt/logs/release {token}: the token's build failed; its mark is
 * let go, so the next download builds at once rather than after BUILD_TIMEOUT_MS.
 */
function releaseRunLogs(
  access: Repo.ContextAccess,
  runId: number,
  attempt: number,
  settle: Ci.RunLogsSettle,
): void {
  CiLogsSql.releaseMark(access.context.sql, runId, attempt, settle.token);
}

export type { DropPartsMessage };
export {
  dispatchJob,
  writableLogJob,
  dropParts,
  liveLog,
  logPartUpload,
  LIVE_PAGE,
  LOG_PART_MAX_BYTES,
  MAX_LOG_PARTS,
  armPrune,
  armPruneAt,
  PRUNE_EVERY_MS,
  BUILD_TIMEOUT_MS,
  BUILDING_RETRY_S,
  builtRunLogs,
  claimRunLogs,
  logsZipKey,
  parseRunLogsSettle,
  releaseRunLogs,
  downloadPlan,
  LOG_MAX_BYTES,
  LOG_RANGE_BYTES,
  logKey,
  logUpload,
  logStored,
  parseLogStored,
  readLog,
  wholeCharacters,
};
