// The stream aspect's table: each stream's acked seq. Only this module writes it.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../../migrations/stream/0001-stream.sql";
import type { Migration } from "@githost/lib/migrate";
import type * as Stream from "./stream.ts";

const streamMigrations: readonly Migration[] = [
  { aspect: "stream", version: 1, name: "stream", sql: migration0001 },
];

/** The last seq applied from `stream`; 0 before its first. */
function ackedSeq(sql: SqlStorage, stream: Stream.Ref): number {
  const row = sql
    .exec<{ acked: number }>(
      "SELECT acked FROM inbox_streams WHERE kind = ? AND id = ? AND epoch = ?",
      stream.kind,
      stream.id,
      stream.epoch,
    )
    .toArray()[0];
  return row?.acked ?? 0;
}

function setAckedSeq(sql: SqlStorage, stream: Stream.Ref, acked: number): void {
  sql.exec(
    "INSERT INTO inbox_streams (kind, id, epoch, acked) VALUES (?, ?, ?, ?) " +
      "ON CONFLICT (kind, id, epoch) DO UPDATE SET acked = excluded.acked",
    stream.kind,
    stream.id,
    stream.epoch,
    acked,
  );
}

export { ackedSeq, setAckedSeq, streamMigrations as migrations };
