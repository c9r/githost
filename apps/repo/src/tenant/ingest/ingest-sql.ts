// The ingest aspect's table: how far each delivering stream has been applied.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../../migrations/ingest/0001-ingest.sql";
import migration0002 from "../../../migrations/ingest/0002-epoch.sql";
import migration0003 from "../../../migrations/ingest/0003-rejected.sql";
import migration0004 from "../../../migrations/ingest/0004-words.sql";
import migration0005 from "../../../migrations/ingest/0005-latest.sql";
import type { Migration } from "@githost/lib/migrate";
import type * as Ingest from "./ingest.ts";

const ingestMigrations: readonly Migration[] = [
  { aspect: "ingest", version: 1, name: "ingest", sql: migration0001 },
  { aspect: "ingest", version: 2, name: "epoch", sql: migration0002 },
  { aspect: "ingest", version: 3, name: "rejected", sql: migration0003 },
  { aspect: "ingest", version: 4, name: "words", sql: migration0004 },
  { aspect: "ingest", version: 5, name: "latest", sql: migration0005 },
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

export type { RejectedRow, StreamRow };

/**
 * Keep an event ingest couldn't apply (once per stream and seq), whole, so it can be applied again
 * (ingest-ops.ts replay). It came in a delivery's body, which bounds it.
 */
function insertRejected(
  sql: SqlStorage,
  stream: Ingest.StreamRef,
  seq: number,
  at: number,
  event: unknown,
  why: string,
): void {
  // The raw event came out of JSON.parse, so it serializes back to a string.
  sql
    .exec(
      "INSERT INTO rejected (stream_kind, stream_id, seq, at, event, why) VALUES (?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT DO NOTHING RETURNING seq",
      stream.kind,
      stream.id,
      seq,
      at,
      JSON.stringify(event),
      why,
    )
    .toArray();
}

/** Why a kept event stays, as its last replay found. */
function setRejectedWhy(
  sql: SqlStorage,
  stream: Ingest.StreamRef,
  seq: number,
  why: string,
): void {
  sql
    .exec(
      "UPDATE rejected SET why = ? WHERE stream_kind = ? AND stream_id = ? AND seq = ? AND why IS NOT ? RETURNING seq",
      why,
      stream.kind,
      stream.id,
      seq,
      why,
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

/** A kept event: its stream, seq, when it was refused, and the event as it arrived (JSON). */
type RejectedRow = {
  readonly kind: "repo" | "account";
  readonly id: number;
  readonly seq: number;
  readonly at: number;
  readonly event: string;
  /** Why it was refused, or stays; null for one kept before reasons were (rejected-why). */
  readonly why: string | null;
};

const REJECTED_COLUMNS =
  "stream_kind AS kind, stream_id AS id, seq, at, event, why FROM rejected";

/** A page of kept events, oldest first, after `after` (when it was refused, then stream and seq). */
function selectRejected(
  sql: SqlStorage,
  after: {
    readonly at: number;
    readonly kind: string;
    readonly id: number;
    readonly seq: number;
  } | null,
  limit: number,
): RejectedRow[] {
  return after === null
    ? sql
        .exec<RejectedRow>(
          "SELECT " +
            REJECTED_COLUMNS +
            " ORDER BY at, stream_kind, stream_id, seq LIMIT ?",
          limit,
        )
        .toArray()
    : sql
        .exec<RejectedRow>(
          "SELECT " +
            REJECTED_COLUMNS +
            " WHERE (at, stream_kind, stream_id, seq) > (?, ?, ?, ?) ORDER BY at, stream_kind, stream_id, seq LIMIT ?",
          after.at,
          after.kind,
          after.id,
          after.seq,
          limit,
        )
        .toArray();
}

/** One kept event, or undefined. */
function selectOneRejected(
  sql: SqlStorage,
  stream: Ingest.StreamRef,
  seq: number,
): RejectedRow | undefined {
  return sql
    .exec<RejectedRow>(
      "SELECT " +
        REJECTED_COLUMNS +
        " WHERE stream_kind = ? AND stream_id = ? AND seq = ?",
      stream.kind,
      stream.id,
      seq,
    )
    .toArray()[0];
}

/** Forget a kept event: it has applied. */
function deleteRejected(
  sql: SqlStorage,
  stream: Ingest.StreamRef,
  seq: number,
): void {
  sql.exec(
    "DELETE FROM rejected WHERE stream_kind = ? AND stream_id = ? AND seq = ?",
    stream.kind,
    stream.id,
    seq,
  );
}

/** A state event of `type` applied at `seq`: kept as the stream's newest of it, if it is. */
function setLatest(
  sql: SqlStorage,
  stream: Ingest.StreamRef,
  type: string,
  seq: number,
): void {
  sql.exec(
    "INSERT INTO latest (stream_kind, stream_id, type, seq) VALUES (?, ?, ?, ?) " +
      "ON CONFLICT DO UPDATE SET seq = excluded.seq WHERE excluded.seq > latest.seq",
    stream.kind,
    stream.id,
    type,
    seq,
  );
}

/** A stream started over (a newer epoch): what its old seqs replaced says nothing about its new ones. */
function clearLatest(sql: SqlStorage, stream: Ingest.StreamRef): void {
  sql.exec(
    "DELETE FROM latest WHERE stream_kind = ? AND stream_id = ?",
    stream.kind,
    stream.id,
  );
}

/** The newest seq of a state event of `type` the stream applied here; 0 when none. */
function selectLatest(
  sql: SqlStorage,
  stream: Ingest.StreamRef,
  type: string,
): number {
  return (
    sql
      .exec<{ seq: number }>(
        "SELECT seq FROM latest WHERE stream_kind = ? AND stream_id = ? AND type = ?",
        stream.kind,
        stream.id,
        type,
      )
      .toArray()[0]?.seq ?? 0
  );
}

function anyRejected(sql: SqlStorage): boolean {
  return sql.exec("SELECT 1 FROM rejected LIMIT 1").toArray().length > 0;
}

export {
  ingestMigrations as migrations,
  anyRejected,
  clearLatest,
  deleteRejected,
  setRejectedWhy,
  insertRejected,
  pruneRejected,
  selectOneRejected,
  selectLatest,
  selectRejected,
  selectStream,
  setLatest,
  setAckedSeq,
};
