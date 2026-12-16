// The ingest aspect's table: how far each delivering stream has been applied.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../../migrations/ingest/0001-ingest.sql";
import migration0002 from "../../../migrations/ingest/0002-epoch.sql";
import migration0003 from "../../../migrations/ingest/0003-rejected.sql";
import migration0004 from "../../../migrations/ingest/0004-words.sql";
import type { Migration } from "@githost/lib/migrate";
import type * as Ingest from "./ingest.ts";

const ingestMigrations: readonly Migration[] = [
  { aspect: "ingest", version: 1, name: "ingest", sql: migration0001 },
  { aspect: "ingest", version: 2, name: "epoch", sql: migration0002 },
  { aspect: "ingest", version: 3, name: "rejected", sql: migration0003 },
  { aspect: "ingest", version: 4, name: "words", sql: migration0004 },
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
/** The most of a rejected event kept: enough to see what it was. */
const REJECTED_BYTES = 4096;

/** Keep an event ingest couldn't apply (once per stream and seq). */
function insertRejected(
  sql: SqlStorage,
  stream: Ingest.StreamRef,
  seq: number,
  at: number,
  event: unknown,
): void {
  // The raw event came out of JSON.parse, so it serializes back to a string.
  sql
    .exec(
      "INSERT INTO rejected (stream_kind, stream_id, seq, at, event) VALUES (?, ?, ?, ?, ?) " +
        "ON CONFLICT DO NOTHING RETURNING seq",
      stream.kind,
      stream.id,
      seq,
      at,
      JSON.stringify(event).slice(0, REJECTED_BYTES),
    )
    .toArray();
}

/** Prune rejected events kept since before `cutoff`, at most `limit`. How many went. */
function pruneRejected(sql: SqlStorage, cutoff: number, limit: number): number {
  return sql
    .exec(
      "DELETE FROM rejected WHERE rowid IN (SELECT rowid FROM rejected WHERE at < ? ORDER BY at LIMIT ?) RETURNING seq",
      cutoff,
      limit,
    )
    .toArray().length;
}

function anyRejected(sql: SqlStorage): boolean {
  return sql.exec("SELECT 1 FROM rejected LIMIT 1").toArray().length > 0;
}

export {
  ingestMigrations as migrations,
  anyRejected,
  insertRejected,
  pruneRejected,
  selectStream,
  setAckedSeq,
};
