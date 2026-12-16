// CI log retention (GitHub's artifact-and-log-retention): how many days a job's log and a run
// attempt's logs ZIP are kept, a repository setting an admin reads and writes (1 to
// MAX_RETENTION_DAYS, DEFAULT_RETENTION_DAYS until set). Every read decides expiry by the setting
// as it is now (CiSql.retentionMs), so a change applies to the logs already stored, as GitHub's does.
//
// ci/prune deletes the expired ones' bytes from the engine's bucket, a bounded step at a time: at
// most PRUNE_BATCH keys (jobs' logs, then ZIPs, oldest first, each one index range), ONE engine
// call (EngineService /logs/delete, a batched R2 delete, under a `log` grant naming exactly those
// keys), then one transaction that marks the logs gone (their rows keep saying "expired") and drops
// the ZIPs' rows. One ci/prune is queued at a time (ci_prune_armed): storing a log or a ZIP arms it
// for the oldest kept one's expiry, no sooner than a day on; a step that found a full batch arms
// the next at once, any other the next expiry, again no sooner than a day on; a shortened setting
// arms it at once. So a step makes 0 or 1 subrequests whatever the backlog.
import { HttpError } from "@githost/lib/http-error";
import { storageKey } from "../git/git-fetch.ts";
import { mintPacksGrant, REQUEST_GRANT_MS } from "../repo/mint.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Ci from "./ci.ts";
import * as CiLogsOps from "./ci-logs-ops.ts";
import * as CiLogsSql from "./ci-logs-sql.ts";
import * as CiSql from "./ci-sql.ts";

/** Most keys one prune step deletes: what one EngineService /logs/delete (one R2 delete) takes. */
const PRUNE_BATCH = 1000;
/** A step whose engine call failed tries again after this: nothing is lost meanwhile. */
const PRUNE_RETRY_MS = 60 * 60 * 1000;

/** GET /ci/retention: the repository's retention, and the most it may be set to. One row. */
function retention(context: Repo.Context): Ci.LogRetention {
  return {
    days: CiSql.selectRetentionDays(context.sql),
    maxDays: CiSql.MAX_RETENTION_DAYS,
  };
}

/** PUT /ci/retention's body: `days`, a whole number of days from 1 to MAX_RETENTION_DAYS, else 422. */
function parseRetentionSet(body: unknown): Ci.LogRetentionSet {
  const days: unknown =
    typeof body === "object" && body !== null
      ? Reflect.get(body, "days")
      : undefined;
  if (
    typeof days !== "number" ||
    !Number.isSafeInteger(days) ||
    days < CiSql.MIN_RETENTION_DAYS ||
    days > CiSql.MAX_RETENTION_DAYS
  )
    throw new HttpError({
      status: 422,
      type: "invalid",
      message:
        "days must be a whole number from " +
        String(CiSql.MIN_RETENTION_DAYS) +
        " to " +
        String(CiSql.MAX_RETENTION_DAYS),
    });
  return { days };
}

/**
 * PUT /ci/retention: the retention set, in one transaction with ci/prune armed for the oldest kept
 * log's expiry under it (at once when that has passed: a shortened retention deletes now). No call.
 */
function setRetention(
  context: Repo.Context,
  set: Ci.LogRetentionSet,
  now: number,
): Ci.LogRetention {
  context.storage.transactionSync(() => {
    CiSql.setRetentionDays(context.sql, set.days);
    CiLogsOps.armPrune(context.sql, now);
  });
  return retention(context);
}

/** What one prune step deletes: its jobs' logs and its ZIPs, and their keys in the bucket. */
interface PruneBatch {
  readonly logs: readonly CiLogsSql.ExpiredLogRow[];
  readonly zips: readonly CiLogsSql.ExpiredZipRow[];
  readonly keys: readonly string[];
  /** The latest time a selected log was stored at. */
  readonly before: number;
}

/**
 * One ci/prune step at `now`: at most PRUNE_BATCH expired keys deleted in one engine call, then
 * marked. It never lets a throw out: a failed engine call arms a retry in PRUNE_RETRY_MS and marks
 * nothing, so the same keys are selected again (a delete of a key already gone is no error).
 * Subrequests: 1 (EngineService /logs/delete), or 0 when nothing has expired.
 */
async function prune(context: Repo.Context, now: number): Promise<void> {
  const { sql } = context;
  const repoId = context.entity.repoId;
  const batch = context.storage.transactionSync((): PruneBatch => {
    CiLogsSql.disarmPrune(sql);
    const before = now - CiSql.retentionMs(sql);
    const logs = CiLogsSql.selectExpiredLogs(sql, before, PRUNE_BATCH);
    const zips =
      logs.length < PRUNE_BATCH
        ? CiLogsSql.selectExpiredZips(sql, before, PRUNE_BATCH - logs.length)
        : [];
    return {
      before,
      logs,
      zips,
      keys: [
        ...new Set(logs.map((l) => CiLogsOps.logKey(repoId, l.logJobId))),
        ...zips.map((z) => CiLogsOps.logsZipKey(repoId, z.runId, z.attempt)),
      ],
    };
  });
  if (batch.keys.length === 0) {
    context.storage.transactionSync(() =>
      CiLogsOps.armPrune(sql, now + CiLogsOps.PRUNE_EVERY_MS),
    );
    return;
  }
  try {
    const repo = storageKey(repoId);
    const scope = { read: [repo], keys: [...batch.keys], forget: [] };
    const grant = await mintPacksGrant(context.env.SERVICE_KEYS, {
      purpose: "log",
      for: null,
      repo,
      write: repo,
      scope,
      rid: crypto.randomUUID(),
      ttlMs: REQUEST_GRANT_MS,
    });
    await context.ports.engine.deleteLogs({ grant, scope }, batch.keys);
  } catch (error) {
    console.error(
      "ci/prune failed; retrying in an hour:",
      error instanceof Error ? error.message : String(error),
    );
    context.storage.transactionSync(() =>
      CiLogsOps.armPruneAt(sql, now + PRUNE_RETRY_MS),
    );
    return;
  }
  context.storage.transactionSync(() => {
    CiLogsSql.markLogsGone(
      sql,
      batch.logs.map((l) => l.jobId),
      batch.before,
      Date.now(),
    );
    CiLogsSql.deleteZips(sql, batch.zips);
    // A full batch may have left more behind: the next step at once. Otherwise the next expiry.
    if (batch.keys.length === PRUNE_BATCH) CiLogsOps.armPruneAt(sql, now);
    else CiLogsOps.armPrune(sql, now + CiLogsOps.PRUNE_EVERY_MS);
  });
}

export {
  PRUNE_BATCH,
  PRUNE_RETRY_MS,
  parseRetentionSet,
  prune,
  retention,
  setRetention,
};
