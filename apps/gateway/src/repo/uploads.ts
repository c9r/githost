// R2 multipart uploads a repository owns. Every multipart upload githost starts under a
// repository's storage (the engine's packs, imports, exports, release assets, CI artifacts and
// caches) is recorded here when it starts and forgotten when it completes or is aborted. One still
// here past `until` was abandoned or failed (its client or engine went away), and the Repo DO's
// alarm aborts it, at most UPLOAD_SWEEP a turn. R2's lifecycle rule for incomplete multipart
// uploads (docs/selfhost/deploy.md) is the backstop, for whatever this record never heard of.
import type { SqlStorage } from "@cloudflare/workers-types";

/**
 * How long a CI artifact's or cache entry's upload may stay unfinished: a day, past any job's
 * time limit, so one still unfinished then was abandoned.
 */
export const CI_UPLOAD_MS = 86_400_000;

/** How long an import's upload may stay unfinished: a day. */
export const IMPORT_UPLOAD_MS = 86_400_000;

/** Uploads the alarm aborts in one turn: one R2 call each. */
export const UPLOAD_SWEEP = 10;

/** An upload as the record holds it. */
export type OwnedUpload = { upload_id: string; key: string; until: number };

/** Record an upload that started: aborted at `until` unless forgotten first. */
export function ownUpload(
  sql: SqlStorage,
  key: string,
  uploadId: string,
  until: number,
): void {
  sql.exec(
    "INSERT INTO r2_uploads (upload_id, key, until) VALUES (?, ?, ?) ON CONFLICT (upload_id) DO UPDATE SET key = excluded.key, until = excluded.until",
    uploadId,
    key,
    until,
  );
}

/** Forget an upload that completed or was aborted. */
export function forgetUpload(sql: SqlStorage, uploadId: string): void {
  sql.exec("DELETE FROM r2_uploads WHERE upload_id = ?", uploadId);
}

/** Uploads past `until`, oldest first, at most `limit`. */
export function dueUploads(
  sql: SqlStorage,
  now: number,
  limit: number,
): OwnedUpload[] {
  return sql
    .exec<OwnedUpload>(
      "SELECT upload_id, key, until FROM r2_uploads WHERE until <= ? ORDER BY until LIMIT ?",
      now,
      limit,
    )
    .toArray();
}

/** When the next recorded upload is due, or undefined when none is recorded. */
export function nextUploadDue(sql: SqlStorage): number | undefined {
  return (
    sql
      .exec<{ until: number }>(
        "SELECT until FROM r2_uploads ORDER BY until LIMIT 1",
      )
      .toArray()[0]?.until ?? undefined
  );
}

/** How many uploads the record holds under `prefix` (an import's are under tmp/imports/). */
export function ownedUnder(sql: SqlStorage, prefix: string): number {
  return sql
    .exec<{ n: number }>(
      "SELECT count(*) AS n FROM r2_uploads WHERE substr(key, 1, ?) = ?",
      prefix.length,
      prefix,
    )
    .one().n;
}

/** How many uploads the record holds (tests and the storage report). */
export function ownedUploads(sql: SqlStorage): number {
  return sql.exec<{ n: number }>("SELECT count(*) AS n FROM r2_uploads").one()
    .n;
}
