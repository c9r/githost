// Workflow run artifacts, main's ci/artifacts.ts on this Domain's rows. A job of its run's current
// attempt reserves an artifact here with every check at once: the name, the size, the retention,
// the owner's storage plan (the Tenant's reserve, the one call, before anything is written), at
// most MAX_RUN_ARTIFACTS a run, and a name a ready artifact of the attempt already has. RepoService
// then drives the bytes as one R2 multipart upload at artifactKey() (ci-service.ts), in parts of at
// most ARTIFACT_PART, and completes it here at the size R2 stored. The API lists ready and expired
// artifacts (actions:read), and deletes them (actions:write); the bytes go through the releases
// aspect's delete queue, and the owner's storage is settled through its settle queue.
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import { storageKey } from "../git/git-fetch.ts";
import { JOB_GRANT_MS } from "../repo/mint.ts";
import * as QueueSql from "@githost/lib/queue-sql";
import * as ReleasesActor from "../releases/releases-actor.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Ci from "./ci.ts";
import type * as Dispatch from "./ci-dispatch.ts";
import * as ArtifactsSql from "./ci-artifacts-sql.ts";
import * as CiDispatchSql from "./ci-dispatch-sql.ts";
import { writableLogJob } from "./ci-logs-ops.ts";
import * as CiRunsSql from "./ci-runs-sql.ts";
import * as CiSql from "./ci-sql.ts";

/** A part of an artifact's upload, at most: 64 MiB (main's ARTIFACT_PART). */
const ARTIFACT_PART = 64 * 2 ** 20;
/** An artifact's bytes, at most: 4 GiB less a part (main's MAX_ARTIFACT). */
const MAX_ARTIFACT = 4 * 2 ** 30 - ARTIFACT_PART;
/** A job's step summary, at most: 1 MiB (main's MAX_SUMMARY). */
const MAX_SUMMARY = 1 << 20;
/** A multipart upload's parts, at most (R2's). */
const MAX_ARTIFACT_PARTS = 10_000;
/** A run's uploading and ready artifacts, at most (main's MAX_RUN_ARTIFACTS). */
const MAX_RUN_ARTIFACTS = 500;
/** Expired artifacts one sweep step retires, at most. */
const EXPIRE_BATCH = 100;

const DAY_MS = 24 * 3600_000;

const invalid = (message: string): never => {
  throw new HttpError({ status: 400, type: "invalid", message });
};

const notFound = (message = "Not Found"): never => {
  throw new HttpError({ status: 404, type: "not-found", message });
};

const conflict = (message: string): never => {
  throw new HttpError({ status: 409, type: "conflict", message });
};

/** An artifact's bytes in R2: `ci/<repo>/artifacts/<id>`, beside the repository's logs. */
function artifactKey(repoId: number, artifactId: number): string {
  return "ci/" + storageKey(repoId) + "/artifacts/" + String(artifactId);
}

/** ci/expire-artifacts: retire the artifacts past their expiry. One waits, for the next to expire. */
interface ExpireArtifactsMessage {
  readonly type: "ci/expire-artifacts";
}

/** Have ci/expire-artifacts run by `at`, in the caller's transaction. */
function enqueueExpiry(context: Repo.Context, at: number): void {
  const message: ExpireArtifactsMessage = { type: "ci/expire-artifacts" };
  QueueSql.ensure(context.sql, message, {
    priority: Queue.PRIORITY_BACKGROUND,
    scheduled: at,
  });
}

/**
 * An artifact still uploading this long after its start was abandoned: the job's claims, the only
 * thing that can send its parts or complete it, are dead by then (mint.ts JOB_GRANT_MS).
 */
const ABANDON_MS = JOB_GRANT_MS + 5 * 60_000;

/** An artifact's upload, checked once it can no longer be finished (receiveAbandon). */
interface AbandonArtifactMessage {
  readonly type: "ci/abandon-artifact";
  readonly artifactId: number;
}

/**
 * ci/abandon-artifact's receiver: an artifact still uploading is failed, as the runner's own abort
 * fails it, and its R2 upload aborted. One R2 call; never throws (an abort R2 refuses is already
 * gone, or the bucket's abort rule's, the backstop).
 */
async function receiveAbandon(
  context: Repo.Context,
  message: AbandonArtifactMessage,
  now: number,
): Promise<void> {
  const open = context.storage.transactionSync(() => {
    const row = ArtifactsSql.selectArtifact(context.sql, message.artifactId);
    if (row === undefined || row.state !== "uploading") return undefined;
    ArtifactsSql.setState(context.sql, row.artifactId, "failed", now);
    return row.uploadId === null
      ? undefined
      : {
          key: artifactKey(row.repoId, row.artifactId),
          uploadId: row.uploadId,
        };
  });
  if (open === undefined) return;
  await context.env.packs
    .resumeMultipartUpload(open.key, open.uploadId)
    .abort()
    .catch((error: unknown) => {
      console.error(
        "ci/abandon-artifact: abort failed:",
        error instanceof Error ? error.message : String(error),
      );
    });
}

/** GitHub's rule for artifact names (actions/toolkit's upload-artifact). */
function validArtifactName(name: string): boolean {
  return (
    name.length > 0 && name.length <= 255 && !/["':<>|*?\\/\r\n]/.test(name)
  );
}

const clashMessage = (name: string): string =>
  "an artifact named " +
  JSON.stringify(name) +
  " already exists in this run; give it another name, or set overwrite: true to replace it";

/** The start's body: the runner's {name, size, digest?, retentionDays?, overwrite?}, else 400. */
function parseArtifactStart(body: unknown): Ci.ArtifactStart {
  if (typeof body !== "object" || body === null || Array.isArray(body))
    return invalid("body must be a JSON object");
  const name: unknown = Reflect.get(body, "name");
  const size: unknown = Reflect.get(body, "size");
  const digest: unknown = Reflect.get(body, "digest");
  const retention: unknown = Reflect.get(body, "retentionDays");
  const overwrite: unknown = Reflect.get(body, "overwrite");
  if (typeof name !== "string" || !validArtifactName(name))
    return invalid(
      "artifact name " +
        JSON.stringify(name) +
        ' is not valid: 1..255 characters, none of " : < > | * ? \\ / or line breaks',
    );
  if (
    typeof size !== "number" ||
    !Number.isSafeInteger(size) ||
    size <= 0 ||
    size > MAX_ARTIFACT
  )
    return invalid("an artifact is 1.." + String(MAX_ARTIFACT) + " bytes");
  let retentionDays: number | undefined;
  if (retention !== undefined && retention !== null && retention !== 0) {
    if (
      typeof retention !== "number" ||
      !Number.isInteger(retention) ||
      retention < 1
    )
      return invalid(
        "retention-days must be 1.." + String(CiSql.MAX_RETENTION_DAYS),
      );
    retentionDays = retention;
  }
  return {
    name,
    bytes: size,
    digest:
      typeof digest === "string" && /^sha256:[0-9a-f]{64}$/.test(digest)
        ? digest
        : null,
    retentionDays,
    overwrite: overwrite === true,
  };
}

/**
 * POST /ci/dispatches/:id/jobs/:jobId/artifacts: reserve an artifact for job `jobId` of the
 * dispatch, of its run's current attempt (409 otherwise). The owner's storage plan first: 403 past
 * it, before anything is written. Then, in one transaction, at most MAX_RUN_ARTIFACTS a run (409)
 * and no ready artifact of the attempt by the name unless `overwrite` (409). Its retention is the
 * repository's, or less when asked.
 */
async function startArtifact(
  access: Repo.ContextAccess,
  ref: Dispatch.Ref,
  jobId: number,
  start: Ci.ArtifactStart,
  now: number,
): Promise<Ci.ArtifactStarted> {
  const { context } = access;
  const job = writableLogJob(context, ref, jobId, false);
  const repo = context.entity;
  const held = await context.ports.tenant.reserve(repo.tenantId, {
    repoId: repo.repoId,
    bytes: start.bytes,
    use: "artifact",
  });
  if (!held.ok)
    throw new HttpError({
      status: 403,
      type: "over-limit",
      message: held.message,
    });
  return context.storage.transactionSync(() => {
    // Checked again: the reserve awaited.
    const current = writableLogJob(context, ref, jobId, false);
    const runId = current.runId ?? notFound();
    const attempt = current.attempt ?? notFound();
    if (ArtifactsSql.countRunArtifacts(context.sql, runId) >= MAX_RUN_ARTIFACTS)
      conflict(
        "a run holds at most " + String(MAX_RUN_ARTIFACTS) + " artifacts",
      );
    const clash = ArtifactsSql.selectReadyNamed(
      context.sql,
      runId,
      start.name,
      0,
    ).some((a) => a.attempt === attempt);
    if (clash && !start.overwrite) conflict(clashMessage(start.name));
    const most = CiSql.selectRetentionDays(context.sql);
    const days = Math.min(start.retentionDays ?? most, most);
    const expiresAt = now + days * DAY_MS;
    const artifactId = ArtifactsSql.insertArtifact(context.sql, {
      repoId: repo.repoId,
      runId,
      attempt,
      jobId: job.checkId,
      name: start.name,
      bytes: start.bytes,
      digest: start.digest,
      overwrite: start.overwrite,
      reservationId: held.reservationId,
      now,
      expiresAt,
    });
    enqueueExpiry(context, expiresAt);
    const abandon: AbandonArtifactMessage = {
      type: "ci/abandon-artifact",
      artifactId,
    };
    QueueSql.enqueue(context.sql, abandon, {
      priority: Queue.PRIORITY_BACKGROUND,
      scheduled: now + ABANDON_MS,
    });
    return {
      artifactId,
      runId,
      key: artifactKey(repo.repoId, artifactId),
      expiresAt,
      partSize: ARTIFACT_PART,
    };
  });
}

/** The dispatch's job's uploading artifact `artifactId`, else 404. */
function uploading(
  context: Repo.Context,
  ref: Dispatch.Ref,
  jobId: number,
  artifactId: number,
): ArtifactsSql.ArtifactRow {
  writableLogJob(context, ref, jobId, false);
  const row = ArtifactsSql.selectArtifact(context.sql, artifactId);
  if (row === undefined || row.jobId !== jobId || row.state !== "uploading")
    return notFound("no such upload");
  return row;
}

/** POST …/artifacts/:artifactId/upload: note the multipart upload RepoService started for it. */
function uploadStarted(
  access: Repo.ContextAccess,
  ref: Dispatch.Ref,
  jobId: number,
  artifactId: number,
  uploadId: string,
  now: number,
): Ci.ArtifactUpload {
  const { context } = access;
  return context.storage.transactionSync(() => {
    const row = uploading(context, ref, jobId, artifactId);
    if (!ArtifactsSql.setUploadId(context.sql, artifactId, uploadId, now))
      conflict("the artifact's upload has started already");
    return { key: artifactKey(row.repoId, artifactId), uploadId };
  });
}

/**
 * GET …/artifacts/:artifactId/upload?uploadId=: the open upload RepoService puts a part to, or
 * completes or aborts; 403 when `uploadId` isn't the artifact's own.
 */
function openUpload(
  access: Repo.ContextAccess,
  ref: Dispatch.Ref,
  jobId: number,
  artifactId: number,
  uploadId: string,
): Ci.ArtifactUpload {
  const row = uploading(access.context, ref, jobId, artifactId);
  if (row.uploadId === null || row.uploadId !== uploadId)
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "the upload id isn't this artifact's upload",
    });
  return { key: artifactKey(row.repoId, artifactId), uploadId };
}

/**
 * POST …/artifacts/:artifactId/complete {uploadId, size}: R2 completed the upload at `size` bytes.
 * Another size than declared fails it (400), as does a ready artifact of the attempt by the name
 * that another job finished first without `overwrite` (409); a failed one's bytes are queued for
 * deletion. Else it's ready, the owner's storage settled at its size, and what it overwrites is
 * deleted.
 */
function completeArtifact(
  access: Repo.ContextAccess,
  ref: Dispatch.Ref,
  jobId: number,
  artifactId: number,
  done: { readonly uploadId: string; readonly size: number },
  now: number,
): { readonly id: number; readonly size: number } {
  const { context } = access;
  // A failure is recorded, then thrown outside the transaction, so it isn't rolled back.
  const failed = context.storage.transactionSync((): HttpError | undefined => {
    const at = openUpload(access, ref, jobId, artifactId, done.uploadId);
    const row =
      ArtifactsSql.selectArtifact(context.sql, artifactId) ?? notFound();
    const fail = (status: number, message: string): HttpError => {
      ArtifactsSql.setState(context.sql, artifactId, "failed", now);
      ReleasesActor.enqueueDelete(context, [at.key], now);
      return new HttpError({
        status,
        type: status === 409 ? "conflict" : "invalid",
        message,
      });
    };
    if (done.size !== row.bytes)
      return fail(
        400,
        "the artifact was declared as " +
          String(row.bytes) +
          " bytes, and " +
          String(done.size) +
          " arrived",
      );
    const older = ArtifactsSql.selectReadyNamed(
      context.sql,
      row.runId,
      row.name,
      artifactId,
    );
    if (row.overwrite === 0 && older.some((o) => o.attempt === row.attempt))
      return fail(409, clashMessage(row.name));
    ArtifactsSql.setState(context.sql, artifactId, "ready", now);
    ReleasesActor.enqueueSettle(
      context,
      "artifact:" + String(artifactId),
      row.bytes,
      row.reservationId ?? undefined,
      now,
    );
    const replaced = row.overwrite === 0 ? [] : older;
    for (const o of replaced) {
      ArtifactsSql.setState(context.sql, o.artifactId, "deleted", now);
      ReleasesActor.enqueueSettle(
        context,
        "artifact-gone:" + String(o.artifactId),
        -o.bytes,
        undefined,
        now,
      );
    }
    ReleasesActor.enqueueDelete(
      context,
      replaced.map((o) => artifactKey(row.repoId, o.artifactId)),
      now,
    );
    return undefined;
  });
  if (failed !== undefined) throw failed;
  return { id: artifactId, size: done.size };
}

/** POST …/artifacts/:artifactId/abort {uploadId}: RepoService aborted the upload; it's failed. */
function abortArtifact(
  access: Repo.ContextAccess,
  ref: Dispatch.Ref,
  jobId: number,
  artifactId: number,
  uploadId: string,
  now: number,
): void {
  const { context } = access;
  context.storage.transactionSync(() => {
    openUpload(access, ref, jobId, artifactId, uploadId);
    ArtifactsSql.setState(context.sql, artifactId, "failed", now);
  });
}

/** The dispatch's own run `runId` (any attempt), else 403: a runner reads only its run's artifacts. */
function dispatchRun(
  context: Repo.Context,
  ref: Dispatch.Ref,
  runId: number,
): void {
  if (!CiDispatchSql.registeredRunAnyAttempt(context.sql, ref, runId))
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "run " + String(runId) + " isn't this dispatch's",
    });
}

/**
 * GET /ci/dispatches/:id/runs/:runId/artifacts: the runner's view for download-artifact, main's
 * artifactsForRun. Per name, the newest ready artifact of any attempt of the dispatch's own run,
 * newest first: {artifacts: [{id, name, size, digest}]}.
 */
function runnerArtifacts(
  access: Repo.ContextAccess,
  ref: Dispatch.Ref,
  runId: number,
): {
  readonly artifacts: {
    id: number;
    name: string;
    size: number;
    digest: string;
  }[];
} {
  dispatchRun(access.context, ref, runId);
  return {
    artifacts: ArtifactsSql.selectRunNewest(access.context.sql, runId).map(
      (a) => ({
        id: a.artifactId,
        name: a.name,
        size: a.bytes,
        digest: a.digest ?? "",
      }),
    ),
  };
}

/**
 * GET /ci/dispatches/:id/artifacts/:artifactId/zip: where a ready artifact of the dispatch's own
 * run is, for RepoService's one R2 get (403 for another run's; 404 for none; 410 once expired).
 */
function runnerZip(
  access: Repo.ContextAccess,
  ref: Dispatch.Ref,
  artifactId: number,
): { readonly key: string; readonly name: string; readonly size: number } {
  const row = listed(access.context, artifactId);
  dispatchRun(access.context, ref, row.runId);
  return artifactZip(access, artifactId);
}

/** A job's step summary in R2: `ci/<repo>/summaries/<job id>`. */
function summaryKey(repoId: number, jobId: number): string {
  return "ci/" + storageKey(repoId) + "/summaries/" + String(jobId);
}

/**
 * POST /ci/dispatches/:id/jobs/:jobId/summary {bytes}: job `jobId` of the dispatch, of its run's
 * current attempt (409 otherwise), stores a step summary of `bytes` (at most MAX_SUMMARY, else
 * 413): noted, and the key RepoService puts it at.
 */
function summaryPut(
  access: Repo.ContextAccess,
  ref: Dispatch.Ref,
  jobId: number,
  bytes: number,
  now: number,
): { readonly key: string } {
  const { context } = access;
  if (!Number.isSafeInteger(bytes) || bytes < 0)
    return invalid("bytes must be a byte count");
  if (bytes > MAX_SUMMARY)
    throw new HttpError({
      status: 413,
      type: "too-large",
      message: "a summary is at most " + String(MAX_SUMMARY) + " bytes",
    });
  return context.storage.transactionSync(() => {
    writableLogJob(context, ref, jobId, false);
    ArtifactsSql.upsertSummary(context.sql, jobId, bytes, now);
    return { key: summaryKey(context.entity.repoId, jobId) };
  });
}

/**
 * GET /ci/jobs/:id/summary: where a job's step summary is, for RepoService's one R2 get, and its
 * size; 404 for no such job, or one that wrote none.
 */
function summaryPlan(
  access: Repo.ContextAccess,
  jobId: number,
): { readonly key: string; readonly size: number } {
  const { sql, entity } = access.context;
  const size = ArtifactsSql.selectSummary(sql, jobId);
  if (size === undefined) return notFound();
  return { key: summaryKey(entity.repoId, jobId), size };
}

/** A row with its run's head, as the API shows it. */
function shown(
  context: Repo.Context,
  row: ArtifactsSql.ArtifactRow,
): Ci.ArtifactVal {
  return ArtifactsSql.valOf(
    row,
    CiRunsSql.selectRun(context.sql, context.entity.repoId, row.runId),
  );
}

/**
 * GET /ci/artifacts[?run=&name=&per_page=&page=]: ready and expired artifacts, newest first, the
 * repository's or one run's (404 for a run it doesn't have), and how many there are.
 */
function listArtifacts(
  access: Repo.ContextAccess,
  f: { readonly runId: number | undefined; readonly name: string | undefined },
  perPage: number,
  page: number,
): { readonly total: number; readonly artifacts: Ci.ArtifactVal[] } {
  const { context } = access;
  if (
    f.runId !== undefined &&
    CiRunsSql.selectRun(context.sql, context.entity.repoId, f.runId) ===
      undefined
  )
    notFound("workflow run not found");
  const { total, rows } = ArtifactsSql.selectListed(
    context.sql,
    f,
    perPage,
    (page - 1) * perPage,
  );
  return { total, artifacts: rows.map((r) => shown(context, r)) };
}

/** A listed artifact (ready or expired), else 404. */
function listed(
  context: Repo.Context,
  artifactId: number,
): ArtifactsSql.ArtifactRow {
  const row = ArtifactsSql.selectArtifact(context.sql, artifactId);
  if (row === undefined || !(row.state === "ready" || row.state === "expired"))
    return notFound();
  return row;
}

/** GET /ci/artifacts/:id: one artifact, ready or expired, else 404. */
function getArtifact(
  access: Repo.ContextAccess,
  artifactId: number,
): Ci.ArtifactVal {
  return shown(access.context, listed(access.context, artifactId));
}

/**
 * GET /ci/artifacts/:id/zip: where a ready artifact's bytes are, for RepoService's one R2 get, and
 * its name and size; 410 once it expired.
 */
function artifactZip(
  access: Repo.ContextAccess,
  artifactId: number,
): { readonly key: string; readonly name: string; readonly size: number } {
  const row = listed(access.context, artifactId);
  if (row.state === "expired")
    throw new HttpError({
      status: 410,
      type: "expired",
      message: "Artifact has expired",
    });
  return {
    key: artifactKey(row.repoId, artifactId),
    name: row.name,
    size: row.bytes,
  };
}

/**
 * DELETE /ci/artifacts/:id: gone from the API at once; its bytes queued for deletion and the
 * owner's storage given back, when they were still stored.
 */
function deleteArtifact(
  access: Repo.ContextAccess,
  artifactId: number,
  now: number,
): void {
  const { context } = access;
  context.storage.transactionSync(() => {
    const row = listed(context, artifactId);
    ArtifactsSql.setState(context.sql, artifactId, "deleted", now);
    if (row.state !== "ready") return;
    ReleasesActor.enqueueDelete(
      context,
      [artifactKey(row.repoId, artifactId)],
      now,
    );
    ReleasesActor.enqueueSettle(
      context,
      "artifact-gone:" + String(artifactId),
      -row.bytes,
      undefined,
      now,
    );
  });
}

/**
 * Retire up to EXPIRE_BATCH artifacts past their expiry: a ready one becomes expired (still listed,
 * as GitHub lists them), an upload that never completed fails; their bytes are queued for deletion
 * and a ready one's storage given back. Whether a full batch went, so the caller runs again.
 */
function expireArtifacts(context: Repo.Context, now: number): boolean {
  return context.storage.transactionSync(() => {
    const due = ArtifactsSql.selectDue(context.sql, now, EXPIRE_BATCH);
    for (const a of due) {
      ArtifactsSql.setState(
        context.sql,
        a.artifactId,
        a.state === "ready" ? "expired" : "failed",
        now,
      );
      if (a.state === "ready")
        ReleasesActor.enqueueSettle(
          context,
          "artifact-gone:" + String(a.artifactId),
          -a.bytes,
          undefined,
          now,
        );
    }
    ReleasesActor.enqueueDelete(
      context,
      due.map((a) => artifactKey(a.repoId, a.artifactId)),
      now,
    );
    // A full batch: there may be more due, so the next step runs at once. Else when the next expires.
    const full = due.length === EXPIRE_BATCH;
    const next = full ? now : ArtifactsSql.selectNextExpiry(context.sql);
    if (next !== null) enqueueExpiry(context, next);
    return full;
  });
}

/** ci/expire-artifacts's receiver: one batch, in one transaction, with no call. */
function receiveExpiry(context: Repo.Context, now: number): Promise<void> {
  expireArtifacts(context, now);
  return Promise.resolve();
}

export type { AbandonArtifactMessage, ExpireArtifactsMessage };
export {
  ABANDON_MS,
  receiveAbandon,
  runnerArtifacts,
  runnerZip,
  receiveExpiry,
  MAX_SUMMARY,
  summaryKey,
  summaryPlan,
  summaryPut,
  ARTIFACT_PART,
  MAX_ARTIFACT,
  MAX_ARTIFACT_PARTS,
  MAX_RUN_ARTIFACTS,
  abortArtifact,
  artifactKey,
  artifactZip,
  completeArtifact,
  deleteArtifact,
  expireArtifacts,
  getArtifact,
  listArtifacts,
  openUpload,
  parseArtifactStart,
  startArtifact,
  uploadStarted,
  validArtifactName,
};
