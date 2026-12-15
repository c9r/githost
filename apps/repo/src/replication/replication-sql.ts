// The replication aspect's tables (migrations/replication). Every statement is by key or a seq range
// bounded by MAX_DELIVER_EVENTS, and every write is called inside the caller's transaction.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../migrations/replication/0001-replication.sql";
import type { Migration } from "@githost/lib/migrate";
import { parseEvent } from "../tenant/ingest/ingest-ops.ts";
import type * as Ingest from "../tenant/ingest/ingest.ts";
import {
  MAX_DELIVER_BYTES,
  MAX_DELIVER_EVENTS,
  destKey,
  type Dest,
  type Outgoing,
} from "./replication.ts";

const replicationMigrations: readonly Migration[] = [
  {
    aspect: "replication",
    version: 1,
    name: "replication",
    sql: migration0001,
  },
];

type CursorRow = {
  readonly dest: string;
  readonly kind: "tenant";
  readonly id: number;
  readonly epoch: number;
  readonly lastSeq: number;
  readonly acked: number;
  readonly dueAt: number | null;
};

const CURSOR_COLUMNS =
  "dest, kind, target_id AS id, epoch, last_seq AS lastSeq, acked, due_at AS dueAt";

function selectCursor(sql: SqlStorage, dest: string): CursorRow | undefined {
  return sql
    .exec<CursorRow>(
      "SELECT " + CURSOR_COLUMNS + " FROM replication_cursor WHERE dest = ?",
      dest,
    )
    .toArray()[0];
}

/** The newest destination of `kind` before `epoch`: where a transfer's removal goes. */
function selectPrevious(
  sql: SqlStorage,
  kind: Dest["kind"],
  epoch: number,
): CursorRow | undefined {
  return sql
    .exec<CursorRow>(
      "SELECT " +
        CURSOR_COLUMNS +
        " FROM replication_cursor WHERE kind = ? AND epoch < ? ORDER BY epoch DESC LIMIT 1",
      kind,
      epoch,
    )
    .toArray()[0];
}

/** Number `body` for `dest` and keep it until acked: its seq. */
function append(
  sql: SqlStorage,
  dest: Dest,
  body: Outgoing,
  at: number,
): number {
  const key = destKey(dest);
  const seq = sql
    .exec<{ readonly lastSeq: number }>(
      "INSERT INTO replication_cursor (dest, kind, target_id, epoch, last_seq) VALUES (?, ?, ?, ?, 1) " +
        "ON CONFLICT (dest) DO UPDATE SET last_seq = last_seq + 1 RETURNING last_seq AS lastSeq",
      key,
      dest.kind,
      dest.id,
      dest.epoch,
    )
    .one().lastSeq;
  sql
    .exec(
      "INSERT INTO replication_out (dest, seq, event) VALUES (?, ?, ?) RETURNING seq",
      key,
      seq,
      JSON.stringify({ ...body, seq, at }),
    )
    .one();
  return seq;
}

/** The events after `acked`, in seq order: at most MAX_DELIVER_EVENTS, and about MAX_DELIVER_BYTES. */
function selectPending(
  sql: SqlStorage,
  dest: string,
  acked: number,
): Ingest.StreamEvent[] {
  const out: Ingest.StreamEvent[] = [];
  let bytes = 0;
  for (const row of sql
    .exec<{ readonly event: string }>(
      "SELECT event FROM replication_out WHERE dest = ? AND seq > ? ORDER BY seq LIMIT ?",
      dest,
      acked,
      MAX_DELIVER_EVENTS,
    )
    .toArray()) {
    bytes += row.event.length;
    if (out.length > 0 && bytes > MAX_DELIVER_BYTES) break;
    // Written by append from a typed body, so it parses; one that doesn't is a bug, skipped loudly.
    const event = parseEvent(JSON.parse(row.event));
    if (event === null) console.error("replication: an unreadable row", dest);
    else out.push(event);
  }
  return out;
}

/** The oldest seq still held for `dest`, if any. */
function selectOldest(sql: SqlStorage, dest: string): number | undefined {
  return (
    sql
      .exec<{ readonly seq: number | null }>(
        "SELECT MIN(seq) AS seq FROM replication_out WHERE dest = ?",
        dest,
      )
      .one().seq ?? undefined
  );
}

/** The destination has applied everything through `seq`: the cursor moves (forward only) and the rows go. */
function ackThrough(sql: SqlStorage, dest: string, seq: number): number {
  const acked = sql
    .exec<{ readonly acked: number }>(
      "UPDATE replication_cursor SET acked = MAX(acked, MIN(?, last_seq)) WHERE dest = ? RETURNING acked",
      seq,
      dest,
    )
    .toArray()[0]?.acked;
  if (acked === undefined) return 0;
  sql
    .exec(
      "DELETE FROM replication_out WHERE dest = ? AND seq <= ? RETURNING seq",
      dest,
      acked,
    )
    .toArray();
  return acked;
}

function setDue(sql: SqlStorage, dest: string, dueAt: number | null): void {
  sql
    .exec(
      "UPDATE replication_cursor SET due_at = ? WHERE dest = ? RETURNING dest",
      dueAt,
      dest,
    )
    .toArray();
}

/** The destination is gone (404, 410): its rows and cursor go, never retried. */
function dropDest(sql: SqlStorage, dest: string): void {
  sql
    .exec("DELETE FROM replication_out WHERE dest = ? RETURNING seq", dest)
    .toArray();
  sql
    .exec("DELETE FROM replication_cursor WHERE dest = ? RETURNING dest", dest)
    .toArray();
}

/** Whether every destination has acked everything recorded for it (the delete saga's drain). */
function drained(sql: SqlStorage): boolean {
  return (
    sql
      .exec<{ readonly n: number }>(
        "SELECT COUNT(*) AS n FROM replication_cursor WHERE acked < last_seq",
      )
      .one().n === 0
  );
}

export type { CursorRow };
export {
  replicationMigrations as migrations,
  ackThrough,
  append,
  drained,
  dropDest,
  selectCursor,
  selectOldest,
  selectPending,
  selectPrevious,
  setDue,
};
