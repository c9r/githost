// The ingest aspect's table: how far each delivering stream has been applied.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../../migrations/ingest/0001-ingest.sql";
import migration0002 from "../../../migrations/ingest/0002-epoch.sql";
import type { Migration } from "@githost/lib/migrate";
import type * as Ingest from "./ingest.ts";

const ingestMigrations: readonly Migration[] = [
  { aspect: "ingest", version: 1, name: "ingest", sql: migration0001 },
  { aspect: "ingest", version: 2, name: "epoch", sql: migration0002 },
];

type StreamRow = { readonly ackedSeq: number; readonly epoch: number };

/** Where a stream stands here: the last seq applied and its epoch; 0 and 0 when none has been. */
function selectStream(sql: SqlStorage, stream: Ingest.StreamRef): StreamRow {
  return (
    sql
      .exec<StreamRow>(
        "SELECT acked_seq AS ackedSeq, epoch FROM streams WHERE kind = ? AND id = ?",
        stream.kind,
        stream.id,
      )
      .toArray()[0] ?? { ackedSeq: 0, epoch: 0 }
  );
}

function setAckedSeq(
  sql: SqlStorage,
  stream: Ingest.StreamRef,
  seq: number,
): number {
  return sql
    .exec<{ readonly ackedSeq: number }>(
      "INSERT INTO streams (kind, id, acked_seq, epoch) VALUES (?, ?, ?, ?) " +
        "ON CONFLICT (kind, id) DO UPDATE SET acked_seq = excluded.acked_seq, epoch = excluded.epoch " +
        "RETURNING acked_seq AS ackedSeq",
      stream.kind,
      stream.id,
      seq,
      stream.epoch ?? 0,
    )
    .one().ackedSeq;
}

export type { StreamRow };
export { ingestMigrations as migrations, selectStream, setAckedSeq };
