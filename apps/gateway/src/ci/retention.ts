// CI's retention (docs/RETENTION.md, PRODUCT.md "How long githost keeps things"). Run records are
// kept forever; what helps debug a run expires:
// - a job's full log (R2 `ci/{key}/logs/<job>`) and a check run's annotations, 90 days after its
//   completed_at, or sooner if the repository shortens it (GitHub's artifact-and-log-retention);
// - artifact rows 90 days after the artifact expired or was deleted (their zips went then);
// - cache rows 90 days after the entry was evicted or deleted.
// Each window counts from a time in the row, never from R2's upload time or a lifecycle rule.
// Each pass is one bounded page (src/retention.ts), with at most one batched R2 delete.
import { pruneByTime } from "../retention";
import { logKey } from "./names";
import { DEFAULT_RETENTION_DAYS, MAX_RETENTION_DAYS } from "./artifacts";

const DAY = 86_400_000;
/** How long rows of expired artifacts and evicted caches stay, from when they ended. */
export const GONE_KEEP_MS = 90 * DAY;
/** Check runs one log pass expires at most (one R2 delete of ≤ this many keys). */
export const LOG_PAGE = 100;
/** Annotations one log pass deletes at most (beyond the first check run, which goes whole). */
export const ANNOTATION_PAGE = 5_000;
const ROW_PAGE = 2_000;

/** The repository's log and artifact retention in days (1..90; ci_meta `log_retention_days`). */
export function retentionDays(sql: SqlStorage): number {
  const v = Number(sql.exec<{ v: string }>("SELECT v FROM ci_meta WHERE k = 'log_retention_days'").toArray()[0]?.v ?? DEFAULT_RETENTION_DAYS);
  return Number.isInteger(v) && v >= 1 && v <= MAX_RETENTION_DAYS ? v : DEFAULT_RETENTION_DAYS;
}

export function setRetentionDays(sql: SqlStorage, days: number): void {
  sql.exec("INSERT OR REPLACE INTO ci_meta (k, v) VALUES ('log_retention_days', ?)", String(days));
}

const hasCi = (sql: SqlStorage) => sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'ci_checks'").toArray().length > 0;

/**
 * One page of check runs whose log and annotations are past the window, oldest completed_at first:
 * their whole logs deleted from R2 in one call (a re-run's carried-over jobs point at the log of
 * the job that wrote it, so only that job's row owns the key), then their annotations deleted and
 * `expired_at` set, in one transaction. The rows stay: the run record is kept forever.
 */
export async function expireCiLogs(storage: DurableObjectStorage, packs: R2Bucket, key: string, now: number): Promise<number | null> {
  const sql = storage.sql;
  if (!hasCi(sql) || !key) return null;
  const keep = retentionDays(sql) * DAY;
  const rows = sql
    .exec<{ id: number; log_job: number | null; log_stored: number; log_parts: number; ann_stored: number }>(
      "SELECT id, log_job, log_stored, log_parts, ann_stored FROM ci_checks WHERE expired_at IS NULL AND completed_at IS NOT NULL AND completed_at < ? ORDER BY completed_at LIMIT ?",
      now - keep,
      LOG_PAGE,
    )
    .toArray();
  const page: typeof rows = [];
  let annotations = 0;
  for (const r of rows) {
    if (page.length && annotations + r.ann_stored > ANNOTATION_PAGE) break;
    page.push(r);
    annotations += r.ann_stored;
  }
  if (page.length) {
    const keys = page.filter((r) => r.log_job === null && r.log_stored === 1).map((r) => logKey(key, r.id));
    // R2 first: a failed delete leaves the rows unexpired, and the pass runs again (retain).
    if (keys.length) await packs.delete(keys);
    const ids = JSON.stringify(page.map((r) => r.id));
    storage.transactionSync(() => {
      sql.exec("DELETE FROM ci_annotations WHERE check_id IN (SELECT value FROM json_each(?))", ids);
      sql.exec("UPDATE ci_checks SET expired_at = ? WHERE id IN (SELECT value FROM json_each(?))", now, ids);
    });
  }
  if (page.length < rows.length || rows.length === LOG_PAGE) return now;
  const oldest = sql.exec<{ t: number | null }>("SELECT completed_at AS t FROM ci_checks WHERE expired_at IS NULL AND completed_at IS NOT NULL ORDER BY completed_at LIMIT 1").toArray()[0]?.t ?? null;
  return oldest === null ? null : oldest + keep;
}

/** One page of artifact rows 90 days past their end (expired or failed: expires_at; deleted: updated_at). */
export function pruneArtifactRows(sql: SqlStorage, now: number): number | null {
  if (!hasCi(sql)) return null;
  return pruneByTime(sql, {
    table: "ci_artifacts",
    time: "(CASE status WHEN 'deleted' THEN updated_at ELSE expires_at END)",
    where: "status IN ('expired', 'failed', 'deleted')",
    cutoff: now - GONE_KEEP_MS,
    keepMs: GONE_KEEP_MS,
    page: ROW_PAGE,
    now,
  });
}

/** How long an upload that never finished keeps its row: failed uploads, not data. */
export const STALE_UPLOAD_KEEP_MS = DAY;

/**
 * One page of cache rows 90 days past their eviction or deletion, and one of uploads still
 * unfinished a day after they began (an upload's accessed_at is its created_at until it's ready,
 * so the LRU index serves it). Their parts are aborted by the bucket's multipart rule.
 */
export function pruneCacheRows(sql: SqlStorage, now: number): number | null {
  if (!hasCi(sql)) return null;
  const gone = pruneByTime(sql, { table: "ci_caches", time: "deleted_at", where: "status = 'deleted'", cutoff: now - GONE_KEEP_MS, keepMs: GONE_KEEP_MS, page: ROW_PAGE, now });
  const stale = pruneByTime(sql, { table: "ci_caches", time: "accessed_at", where: "status = 'uploading'", cutoff: now - STALE_UPLOAD_KEEP_MS, keepMs: STALE_UPLOAD_KEEP_MS, page: ROW_PAGE, now });
  return gone === null ? stale : stale === null ? gone : Math.min(gone, stale);
}
