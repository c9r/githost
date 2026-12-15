// The stream aspect's table: each stream's acked seq. Only this module writes it.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../../migrations/stream/0001-stream.sql";
import type { Migration } from "@githost/lib/migrate";
import type * as Stream from "./stream.ts";

const streamMigrations: readonly Migration[] = [
  { aspect: "stream", version: 1, name: "stream", sql: migration0001 },
];

/** Where a sender's stream stands here: its newest epoch and that epoch's last applied seq. */
interface StreamPlace {
  readonly epoch: number;
  readonly acked: number;
}

/** The place of `stream`'s sender (by kind and id, any epoch); undefined before its first. */
function place(sql: SqlStorage, stream: Stream.Ref): StreamPlace | undefined {
  return sql
    .exec<{ epoch: number; acked: number }>(
      "SELECT epoch, acked FROM inbox_streams WHERE kind = ? AND id = ?",
      stream.kind,
      stream.id,
    )
    .toArray()[0];
}

function setAckedSeq(sql: SqlStorage, stream: Stream.Ref, acked: number): void {
  sql.exec(
    "INSERT INTO inbox_streams (kind, id, epoch, acked) VALUES (?, ?, ?, ?) " +
      "ON CONFLICT (kind, id) DO UPDATE SET epoch = excluded.epoch, acked = excluded.acked",
    stream.kind,
    stream.id,
    stream.epoch,
    acked,
  );
}

export type { StreamPlace as Place };
export { place, setAckedSeq, streamMigrations as migrations };
