// CI's retention (docs/selfhost/retention.md, PRODUCT.md "How long githost keeps things"). Run records are
// kept forever; what helps debug a run expires:
// - a job's full log (R2 `ci/{key}/logs/<job>`) and a check run's annotations, 90 days after its
//   completed_at, or sooner if the repository shortens it (GitHub's artifact-and-log-retention);
// - artifact rows 90 days after the artifact expired or was deleted (their zips went then);
// - cache rows 90 days after the entry was evicted or deleted.
// And what's kept forever but needn't stay in the row: past 90 days a check run's output.text and
// steps move to R2 (`ci/{key}/checks/<id>.json`, exported), served from there in one get.
// Each window counts from a time in the row, never from R2's upload time or a lifecycle rule.
// Each pass is one bounded page (src/retention.ts), with at most one batched R2 delete.
import type {
  DurableObjectStorage,
  R2Bucket,
  SqlStorage,
} from "@cloudflare/workers-types";
import { pruneByTime } from "../retention";
import { checkArchiveKey, logKey } from "./names";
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
  const v = Number(
    sql
      .exec<{ v: string }>(
        "SELECT v FROM ci_meta WHERE k = 'log_retention_days'",
      )
      .toArray()[0]?.v ?? DEFAULT_RETENTION_DAYS,
  );
  return Number.isInteger(v) && v >= 1 && v <= MAX_RETENTION_DAYS
    ? v
    : DEFAULT_RETENTION_DAYS;
}

export function setRetentionDays(sql: SqlStorage, days: number): void {
  sql.exec(
    "INSERT OR REPLACE INTO ci_meta (k, v) VALUES ('log_retention_days', ?)",
    String(days),
  );
}

const hasCi = (sql: SqlStorage) =>
  sql
    .exec(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'ci_checks'",
    )
    .toArray().length > 0;

/**
 * One page of check runs whose log and annotations are past the window, oldest completed_at first:
 * their whole logs deleted from R2 in one call (a re-run's carried-over jobs point at the log of
 * the job that wrote it, so only that job's row owns the key), then their annotations deleted and
 * `expired_at` set, in one transaction. The rows stay: the run record is kept forever.
 */
export async function expireCiLogs(
  storage: DurableObjectStorage,
  packs: R2Bucket,
  key: string,
  now: number,
): Promise<number | undefined> {
  const sql = storage.sql;
  if (!hasCi(sql) || key === "") return undefined;
  const keep = retentionDays(sql) * DAY;
  const rows = sql
    .exec<{
      id: number;
      log_job: number | null;
      log_stored: number;
      log_parts: number;
      ann_stored: number;
    }>(
      "SELECT id, log_job, log_stored, log_parts, ann_stored FROM ci_checks WHERE expired_at IS NULL AND completed_at IS NOT NULL AND completed_at < ? ORDER BY completed_at LIMIT ?",
      now - keep,
      LOG_PAGE,
    )
    .toArray();
  const page: typeof rows = [];
  let annotations = 0;
  for (const r of rows) {
    if (page.length > 0 && annotations + r.ann_stored > ANNOTATION_PAGE) break;
    page.push(r);
    annotations += r.ann_stored;
  }
  if (page.length > 0) {
    const keys = page
      .filter((r) => r.log_job === null && r.log_stored === 1)
      .map((r) => logKey(key, r.id));
    // R2 first: a failed delete leaves the rows unexpired, and the pass runs again (retain).
    if (keys.length > 0) await packs.delete(keys);
    const ids = JSON.stringify(page.map((r) => r.id));
    storage.transactionSync(() => {
      sql.exec(
        "DELETE FROM ci_annotations WHERE check_id IN (SELECT value FROM json_each(?))",
        ids,
      );
      sql.exec(
        "UPDATE ci_checks SET expired_at = ? WHERE id IN (SELECT value FROM json_each(?))",
        now,
        ids,
      );
    });
  }
  if (page.length < rows.length || rows.length === LOG_PAGE) return now;
  const oldest =
    sql
      .exec<{ t: number | null }>(
        "SELECT completed_at AS t FROM ci_checks WHERE expired_at IS NULL AND completed_at IS NOT NULL ORDER BY completed_at LIMIT 1",
      )
      .toArray()[0]?.t ?? null;
  return oldest === null ? undefined : oldest + keep;
}

/** One page of artifact rows 90 days past their end (expired or failed: expires_at; deleted: updated_at). */
export function pruneArtifactRows(
  sql: SqlStorage,
  now: number,
): number | undefined {
  if (!hasCi(sql)) return undefined;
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
export function pruneCacheRows(
  sql: SqlStorage,
  now: number,
): number | undefined {
  if (!hasCi(sql)) return undefined;
  const gone = pruneByTime(sql, {
    table: "ci_caches",
    time: "deleted_at",
    where: "status = 'deleted'",
    cutoff: now - GONE_KEEP_MS,
    keepMs: GONE_KEEP_MS,
    page: ROW_PAGE,
    now,
  });
  const stale = pruneByTime(sql, {
    table: "ci_caches",
    time: "accessed_at",
    where: "status = 'uploading'",
    cutoff: now - STALE_UPLOAD_KEEP_MS,
    keepMs: STALE_UPLOAD_KEEP_MS,
    page: ROW_PAGE,
    now,
  });
  return gone === undefined
    ? stale
    : stale === undefined
      ? gone
      : Math.min(gone, stale);
}

/** When a check run's output.text and steps move to R2: 90 days after completed_at (fixed). */
export const ARCHIVE_AFTER_MS = 90 * DAY;
/**
 * Steps stay in the row up to this many bytes serialized (20 steps are about 3 KB): lists of jobs
 * (`gh run view`) read them there. Larger ones move with output.text.
 */
export const INLINE_STEPS = 8_192;
/** Check runs one archive pass moves at most: one R2 put each. */
export const ARCHIVE_PAGE = 20;

/** What moved: the check run's output.text, and its steps (as stored) when they were too big for the row. */
export type CheckArchive = { text: string | null; steps: unknown[] | null };

/**
 * One page of check runs past 90 days: each one's output.text, and its steps if they're over
 * INLINE_STEPS, written to R2, then taken out of its row in one transaction (title, summary,
 * conclusion, times and ordinary steps stay). A re-run's
 * carried-over job has the same steps as the job it copies (`log_job`), so it writes nothing and
 * reads that job's object; it's archived after it (same completed_at, higher id).
 */
export async function archiveChecks(
  storage: DurableObjectStorage,
  packs: R2Bucket,
  key: string,
  now: number,
): Promise<number | undefined> {
  const sql = storage.sql;
  if (!hasCi(sql) || key === "") return undefined;
  const rows = sql
    .exec<{
      id: number;
      log_job: number | null;
      output: string | null;
      steps: string | null;
    }>(
      "SELECT id, log_job, output, steps FROM ci_checks WHERE archived_at IS NULL AND completed_at IS NOT NULL AND completed_at < ? ORDER BY completed_at, id LIMIT ?",
      now - ARCHIVE_AFTER_MS,
      ARCHIVE_PAGE,
    )
    .toArray();
  if (rows.length > 0) {
    for (const r of rows) {
      if (r.log_job !== null) continue;
      const text =
        r.output !== null
          ? ((JSON.parse(r.output) as { text?: string | null | undefined })
              .text ?? null)
          : null;
      const steps =
        r.steps !== null && r.steps.length > INLINE_STEPS
          ? (JSON.parse(r.steps) as unknown[])
          : null;
      if (text === null && steps === null) continue;
      // R2 first: a failed put leaves the row whole, and the pass runs again (retain).
      await packs.put(
        checkArchiveKey(key, r.id),
        JSON.stringify({ text, steps } satisfies CheckArchive),
        { httpMetadata: { contentType: "application/json" } },
      );
    }
    storage.transactionSync(() => {
      for (const r of rows)
        sql.exec(
          "UPDATE ci_checks SET output = CASE WHEN output IS NULL THEN NULL ELSE json_remove(output, '$.text') END, steps = CASE WHEN length(steps) > ? THEN NULL ELSE steps END, archived_at = ? WHERE id = ?",
          INLINE_STEPS,
          now,
          r.id,
        );
    });
  }
  return rows.length === ARCHIVE_PAGE ? now : archiveDue(sql, now);
}

/**
 * When archiveChecks next has a page to archive: now, the time the oldest unarchived check run
 * turns 90 days old, or null when there's none. Local SQL only: the Repo alarm's other turn
 * schedules the archive's own turn with it (repo.ts).
 */
export function archiveDue(sql: SqlStorage, now: number): number | undefined {
  if (!hasCi(sql)) return undefined;
  const oldest =
    sql
      .exec<{ t: number | null }>(
        "SELECT completed_at AS t FROM ci_checks WHERE archived_at IS NULL AND completed_at IS NOT NULL ORDER BY completed_at, id LIMIT 1",
      )
      .toArray()[0]?.t ?? null;
  return oldest === null ? undefined : Math.max(now, oldest + ARCHIVE_AFTER_MS);
}

/** A check run's archived output.text and steps: one R2 get (undefined if it had none). */
export async function readCheckArchive(
  packs: R2Bucket,
  key: string,
  c: { id: number; log_job: number | null },
): Promise<CheckArchive | undefined> {
  const obj = await packs.get(checkArchiveKey(key, c.log_job ?? c.id));
  return obj !== null ? await obj.json<CheckArchive>() : undefined;
}
