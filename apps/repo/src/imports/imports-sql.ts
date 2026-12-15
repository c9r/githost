// The imports aspect's table (migrations/imports): each open import's R2 multipart upload, owned
// here until it completes or expires.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/imports/0001-imports.sql";

const importsMigrations: readonly Migration[] = [
  { aspect: "imports", version: 1, name: "imports", sql: migration0001 },
];

interface OpenImport {
  readonly importId: string;
  readonly uploadId: string;
  readonly objectKey: string;
  readonly until: number;
}

function insertImport(sql: SqlStorage, row: OpenImport): void {
  sql
    .exec(
      "INSERT INTO imports (import_id, upload_id, object_key, until) VALUES (?, ?, ?, ?) RETURNING import_id",
      row.importId,
      row.uploadId,
      row.objectKey,
      row.until,
    )
    .toArray();
}

function selectImport(
  sql: SqlStorage,
  importId: string,
): OpenImport | undefined {
  return sql
    .exec<{
      importId: string;
      uploadId: string;
      objectKey: string;
      until: number;
    }>(
      "SELECT import_id AS importId, upload_id AS uploadId, object_key AS objectKey, until FROM imports WHERE import_id = ?",
      importId,
    )
    .toArray()[0];
}

/** The import, taken: it's no longer open. Undefined when it wasn't. */
function takeImport(sql: SqlStorage, importId: string): OpenImport | undefined {
  return sql
    .exec<{
      importId: string;
      uploadId: string;
      objectKey: string;
      until: number;
    }>(
      "DELETE FROM imports WHERE import_id = ? RETURNING import_id AS importId, upload_id AS uploadId, object_key AS objectKey, until",
      importId,
    )
    .toArray()[0];
}

export type { OpenImport };
export {
  importsMigrations as migrations,
  insertImport as insert,
  selectImport as select,
  takeImport as take,
};
