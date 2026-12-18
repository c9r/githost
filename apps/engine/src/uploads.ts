// The multipart uploads an EngineDomain owns: every one its Container starts through EngineEgress
// under this repository, from the start until it completes or is aborted. EngineEgress records the
// start and the end; the Domain's alarm aborts what's still open past its deadline, so an upload
// whose Container died mid-way (killed, out of memory, its machine gone) is aborted all the same.
// The gateway's repo/uploads.ts, for the engine's own uploads. The bucket's abort rule
// (scripts/selfhost-system.ts) stays the backstop for a Domain that never wakes again.
//
// The table is the Domain's only SQL (its storage otherwise is a few kv values with no schema): one
// migration, checked once per wake (lib/migrate.ts Schema). A repository whose Container never
// started an upload has no table, and reading it writes nothing.

import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";

/** The most uploads one alarm turn aborts: one R2 call each. */
export const UPLOAD_SWEEP = 10;

/** One open upload: its R2 key and id, and when the alarm aborts it. */
export interface OwnedUpload {
  key: string;
  upload_id: string;
  until: number;
}

/** The table's migrations. */
export const migrations: readonly Migration[] = [
  {
    aspect: "uploads",
    version: 1,
    name: "engine-uploads",
    sql:
      "CREATE TABLE IF NOT EXISTS engine_uploads (upload_id TEXT PRIMARY KEY, key TEXT NOT NULL, until INTEGER NOT NULL);" +
      "CREATE INDEX IF NOT EXISTS engine_uploads_until ON engine_uploads (until);",
  },
];

/** An upload just started: abort it at `until` unless it ends first. */
export function ownUpload(
  sql: SqlStorage,
  key: string,
  uploadId: string,
  until: number,
): void {
  sql.exec(
    "INSERT INTO engine_uploads (upload_id, key, until) VALUES (?, ?, ?) ON CONFLICT (upload_id) DO UPDATE SET key = excluded.key, until = excluded.until",
    uploadId,
    key,
    until,
  );
}

/** What startOwned needs of a multipart upload: its id, and its abort. */
export interface Abortable {
  readonly uploadId: string;
  abort(): Promise<void>;
}

/**
 * Start an upload and give it its owner. An upload nobody owns would stay open with no one to
 * abort it, and its id never reaches whoever would finish it: when owning fails, it's aborted
 * here and the start fails.
 */
export async function startOwned<U extends Abortable>(
  start: () => Promise<U>,
  own: (uploadId: string) => Promise<void>,
): Promise<U> {
  const up = await start();
  try {
    await own(up.uploadId);
  } catch (error) {
    await up.abort().catch(() => undefined);
    throw error;
  }
  return up;
}

/** An upload completed or aborted: nothing left to abort. */
export function forgetUpload(sql: SqlStorage, uploadId: string): void {
  sql.exec("DELETE FROM engine_uploads WHERE upload_id = ?", uploadId);
}

/** At most `limit` uploads past their deadline at `now`, earliest first. */
export function dueUploads(
  sql: SqlStorage,
  now: number,
  limit: number,
): OwnedUpload[] {
  return sql
    .exec<{
      key: string;
      upload_id: string;
      until: number;
    }>(
      "SELECT key, upload_id, until FROM engine_uploads WHERE until <= ? ORDER BY until LIMIT ?",
      now,
      limit,
    )
    .toArray();
}

/** The earliest deadline still open, or undefined when nothing is. */
export function nextUploadDue(sql: SqlStorage): number | undefined {
  const row = sql
    .exec<{ until: number | null }>(
      "SELECT min(until) AS until FROM engine_uploads",
    )
    .one();
  return row.until ?? undefined;
}

/** How many uploads are open. */
export function ownedUploads(sql: SqlStorage): number {
  return sql
    .exec<{ n: number }>("SELECT count(*) AS n FROM engine_uploads")
    .one().n;
}
