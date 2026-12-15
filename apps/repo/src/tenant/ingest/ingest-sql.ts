// The ingest aspect's table: how far each delivering stream has been applied.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../../migrations/ingest/0001-ingest.sql";
import type { Migration } from "../../lib/migrate.ts";
import type * as Ingest from "./ingest.ts";

const ingestMigrations: readonly Migration[] = [
  { aspect: "ingest", version: 1, name: "ingest", sql: migration0001 },
];

/** The last seq applied from a stream; 0 when none has been. */
function ackedSeq(sql: SqlStorage, stream: Ingest.StreamRef): number {
  return (
    sql
      .exec<{ readonly ackedSeq: number }>(
        "SELECT acked_seq AS ackedSeq FROM streams WHERE kind = ? AND id = ?",
        stream.kind,
        stream.id,
      )
      .toArray()[0]?.ackedSeq ?? 0
  );
}

function setAckedSeq(
  sql: SqlStorage,
  stream: Ingest.StreamRef,
  seq: number,
): number {
  return sql
    .exec<{ readonly ackedSeq: number }>(
      "INSERT INTO streams (kind, id, acked_seq) VALUES (?, ?, ?) " +
        "ON CONFLICT (kind, id) DO UPDATE SET acked_seq = excluded.acked_seq " +
        "RETURNING acked_seq AS ackedSeq",
      stream.kind,
      stream.id,
      seq,
    )
    .one().ackedSeq;
}

export { ingestMigrations as migrations, ackedSeq, setAckedSeq };
