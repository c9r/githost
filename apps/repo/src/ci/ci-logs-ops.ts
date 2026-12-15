// A job's log (program design/ci.md, "Logs"). The runner uploads it whole when the job ends, under a
// `log` grant this Domain mints for that one key; RepoService's log upload (ci-service.ts)
// carries the bytes to EngineService, then records here the size the engine answered. A read takes one
// bounded range from the engine at a time, cut at a character, and names where the next starts, so
// a long log reads in pieces and no request holds more than LOG_RANGE_BYTES of it.
//
// The bytes live in the engine's bucket at `ci/<repo>/logs/<job id>`, outside the packs collection
// lists and deletes. When a log expires (LOG_RETENTION_MS after it was stored) the read says so.
// Nothing here deletes the bytes: that's a lifecycle rule on the bucket's `ci/` at the same age,
// set at deploy (the deploy docs, beside the multipart rule). Until it's set, expired logs and a
// deleted repository's logs stay in R2.
import type { Granted } from "@githost/engine/contract";
import { HttpError } from "@githost/lib/http-error";
import { storageKey } from "../git/git-fetch.ts";
import { mintPacksGrant, REQUEST_GRANT_MS } from "../repo/mint.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Ci from "./ci.ts";
import type * as Dispatch from "./ci-dispatch.ts";
import * as CiDispatchSql from "./ci-dispatch-sql.ts";
import * as CiRunsSql from "./ci-runs-sql.ts";
import * as CiSql from "./ci-sql.ts";

/** Most bytes a job's log stores: the engine's own cap (apps/engine logs.ts MAX_LOG). */
const LOG_MAX_BYTES = 64 * 1024 * 1024;
/** Most bytes one read takes from the engine: its range cap (apps/engine logs.ts MAX_LOG_RANGE). */
const LOG_RANGE_BYTES = 1024 * 1024;

const notFound = (jobId: number, what = "job"): never => {
  throw new HttpError({
    status: 404,
    type: "not-found",
    message: what + " " + String(jobId) + " not found",
  });
};

/** A job's log key in the engine's bucket. */
function logKey(repoId: number, jobId: number): string {
  return "ci/" + storageKey(repoId) + "/logs/" + String(jobId);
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

/** The job `jobId`, if the dispatch's claims reach it: one of its own runs' jobs, else 403. */
function dispatchJob(
  context: Repo.Context,
  ref: Dispatch.Ref,
  jobId: number,
): Ci.CheckVal {
  const { sql } = context;
  const job =
    CiRunsSql.selectJob(sql, context.entity.repoId, jobId) ?? notFound(jobId);
  if (job.runId === null || !CiDispatchSql.registeredRun(sql, ref, job.runId))
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "job " + String(jobId) + " isn't this dispatch's",
    });
  return job;
}

/** POST /ci/dispatches/:id/jobs/:jobId/log: the grant the runner uploads the job's log under. */
async function logUpload(
  access: Repo.ContextAccess,
  ref: Dispatch.Ref,
  jobId: number,
): Promise<Ci.LogUpload> {
  dispatchJob(access.context, ref, jobId);
  const { grant, scope, key } = await logGrant(access.context, jobId, true);
  return { grant, scope, key, maxBytes: LOG_MAX_BYTES };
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
    dispatchJob(context, ref, jobId);
    CiRunsSql.setJobLog(context.sql, jobId, stored.bytes, now);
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
    .exec<{ bytes: number | null; at: number | null }>(
      "SELECT log_bytes AS bytes, log_at AS at FROM ci_checks WHERE check_id = ? AND kind = 'job'",
      jobId,
    )
    .toArray()[0];
  if (row === undefined) return notFound(jobId);
  const state = CiSql.logOf(row.at, now);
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

export {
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
