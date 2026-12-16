// The imports aspect's table (migrations/imports): each open import's R2 multipart upload, owned
// here until it completes or expires.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/imports/0001-imports.sql";
import migration0002 from "../../migrations/imports/0002-completed.sql";
import migration0003 from "../../migrations/imports/0003-declared.sql";

const importsMigrations: readonly Migration[] = [
  { aspect: "imports", version: 1, name: "imports", sql: migration0001 },
  { aspect: "imports", version: 2, name: "completed", sql: migration0002 },
  { aspect: "imports", version: 3, name: "declared", sql: migration0003 },
];

interface OpenImport {
  readonly importId: string;
  readonly uploadId: string;
  readonly objectKey: string;
  readonly until: number;
  /** The size its start declared, which its parts make exactly; null for one started before. */
  readonly declared: number | null;
  /** Its reservation at the payer's Tenant, until a complete hands it to its receive. */
  readonly hold: string | null;
}

/** An import as it stands: its upload, and once completed its size and any receive open for it. */
interface ImportRow extends OpenImport {
  /** The completed object's bytes; null while the upload is open. */
  readonly size: number | null;
  /** The receive a complete has open for it; null for none. */
  readonly receive: string | null;
}

const COLUMNS =
  "import_id AS importId, upload_id AS uploadId, object_key AS objectKey, until, declared, hold, size, receive";

function insertImport(sql: SqlStorage, row: OpenImport): void {
  sql
    .exec(
      "INSERT INTO imports (import_id, upload_id, object_key, until, declared, hold) VALUES (?, ?, ?, ?, ?, ?) RETURNING import_id",
      row.importId,
      row.uploadId,
      row.objectKey,
      row.until,
      row.declared,
      row.hold,
    )
    .toArray();
}

function selectImport(
  sql: SqlStorage,
  importId: string,
): ImportRow | undefined {
  return sql
    .exec<{
      importId: string;
      uploadId: string;
      objectKey: string;
      until: number;
      declared: number | null;
      hold: string | null;
      size: number | null;
      receive: string | null;
    }>("SELECT " + COLUMNS + " FROM imports WHERE import_id = ?", importId)
    .toArray()[0];
}

/** The upload completed as an object of `size` bytes. */
function completed(sql: SqlStorage, importId: string, size: number): void {
  sql.exec("UPDATE imports SET size = ? WHERE import_id = ?", size, importId);
}

/** The import's reservation, handed to a receive: the receive settles it from here. */
function takeHold(sql: SqlStorage, importId: string): void {
  sql.exec("UPDATE imports SET hold = NULL WHERE import_id = ?", importId);
}

/** The receive a complete opened for the import; null when none is open. */
function setReceive(
  sql: SqlStorage,
  importId: string,
  receive: string | null,
): void {
  sql.exec(
    "UPDATE imports SET receive = ? WHERE import_id = ?",
    receive,
    importId,
  );
}

/** The import's receive, cleared only if it's still `receive` (a later complete's stays). */
function clearReceive(
  sql: SqlStorage,
  importId: string,
  receive: string,
): void {
  sql.exec(
    "UPDATE imports SET receive = NULL WHERE import_id = ? AND receive = ?",
    importId,
    receive,
  );
}

/** How many imports the repository has open. */
function countOpen(sql: SqlStorage): number {
  return sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM imports").one().n;
}

/** The import, taken: applied, or expired. Undefined when it wasn't there. */
/** Every open import's id, at most `limit` (the open-import cap bounds them). */
function selectIds(sql: SqlStorage, limit: number): string[] {
  return sql
    .exec<{ id: string }>(
      "SELECT import_id AS id FROM imports ORDER BY import_id LIMIT ?",
      limit,
    )
    .toArray()
    .map((r) => r.id);
}

function takeImport(sql: SqlStorage, importId: string): ImportRow | undefined {
  return sql
    .exec<{
      importId: string;
      uploadId: string;
      objectKey: string;
      until: number;
      declared: number | null;
      hold: string | null;
      size: number | null;
      receive: string | null;
    }>("DELETE FROM imports WHERE import_id = ? RETURNING " + COLUMNS, importId)
    .toArray()[0];
}

export type { ImportRow, OpenImport };
export {
  importsMigrations as migrations,
  clearReceive,
  completed,
  countOpen,
  setReceive,
  takeHold,
  insertImport as insert,
  selectImport as select,
  selectIds,
  takeImport as take,
};
