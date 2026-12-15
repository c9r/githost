// The stored table: one row, written only here. addStoredBytes runs inside the caller's transaction,
// so a change and its count commit together; it queues one stored/settle while none is queued.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import migration0001 from "../../migrations/stored/0001-stored.sql";
import type * as Stored from "./stored.ts";

const storedMigrations: readonly Migration[] = [
  { aspect: "stored", version: 1, name: "stored", sql: migration0001 },
];

/** Add `delta` bytes (negative: freed) to the repository's total, inside the caller's transaction. */
function addStoredBytes(sql: SqlStorage, delta: number): void {
  if (!Number.isSafeInteger(delta))
    throw new Error("stored bytes must change by an integer");
  if (delta === 0) return;
  const { queued } = sql
    .exec<{ queued: number }>("SELECT queued FROM stored WHERE id = 1")
    .one();
  sql.exec(
    "UPDATE stored SET bytes = bytes + ?1, unsettled = unsettled + ?1, queued = 1 WHERE id = 1",
    delta,
  );
  if (queued === 0)
    QueueSql.enqueue(
      sql,
      { type: "stored/settle" },
      { priority: Queue.PRIORITY_BACKGROUND },
    );
}

function selectStored(sql: SqlStorage): Stored.Val {
  return sql
    .exec<{ bytes: number; unsettled: number }>(
      "SELECT bytes, unsettled FROM stored WHERE id = 1",
    )
    .one();
}

/**
 * The settle to send: the one in flight if there is one, else everything unsettled, taken out of
 * `unsettled` and kept as pending with the next seq. Undefined when there's nothing to tell.
 */
function takePending(sql: SqlStorage): Stored.Pending | undefined {
  const row = sql
    .exec<{
      unsettled: number;
      seq: number;
      pendingSeq: number | null;
      pendingBytes: number | null;
    }>(
      "SELECT unsettled, seq, pending_seq AS pendingSeq, pending_bytes AS pendingBytes FROM stored WHERE id = 1",
    )
    .one();
  if (row.pendingSeq !== null && row.pendingBytes !== null)
    return { seq: row.pendingSeq, bytes: row.pendingBytes };
  if (row.unsettled === 0) return undefined;
  const seq = row.seq + 1;
  sql.exec(
    "UPDATE stored SET unsettled = 0, seq = ?, pending_seq = ?, pending_bytes = ? WHERE id = 1",
    seq,
    seq,
    row.unsettled,
  );
  return { seq, bytes: row.unsettled };
}

/** The Tenant answered `seq`: clear it. True when more is unsettled (the receiver goes again). */
function settled(sql: SqlStorage, seq: number): boolean {
  sql.exec(
    "UPDATE stored SET pending_seq = NULL, pending_bytes = NULL WHERE id = 1 AND pending_seq = ?",
    seq,
  );
  const { unsettled } = sql
    .exec<{ unsettled: number }>("SELECT unsettled FROM stored WHERE id = 1")
    .one();
  if (unsettled === 0) sql.exec("UPDATE stored SET queued = 0 WHERE id = 1");
  return unsettled !== 0;
}

export {
  storedMigrations as migrations,
  addStoredBytes,
  selectStored as select,
  takePending,
  settled,
};
