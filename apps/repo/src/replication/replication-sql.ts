// The replication aspect's tables (migrations/replication). Every statement is by key or a seq range
// bounded by MAX_DELIVER_EVENTS, and every write is called inside the caller's transaction.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../migrations/replication/0001-replication.sql";
import type { Migration } from "@githost/lib/migrate";
import { isObject } from "../tenant/tenant-parse.ts";
import migration0002 from "../../migrations/replication/0002-inbox.sql";
import {
  MAX_DELIVER_BYTES,
  MAX_DELIVER_EVENTS,
  destKey,
  type Body,
  type Dest,
  type DestKind,
  type Unread,
} from "./replication.ts";

const replicationMigrations: readonly Migration[] = [
  {
    aspect: "replication",
    version: 1,
    name: "replication",
    sql: migration0001,
  },
  {
    aspect: "replication",
    version: 2,
    name: "inbox",
    sql: migration0002,
  },
];

type CursorRow = {
  readonly dest: string;
  readonly kind: DestKind;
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
function append(sql: SqlStorage, dest: Dest, body: Body, at: number): number {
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

/**
 * The events after `acked`, in seq order, read by `parse` (the destination kind's reader): at most
 * MAX_DELIVER_EVENTS, and about MAX_DELIVER_BYTES. One that doesn't read is sent all the same
 * (Unread): a destination takes a stream only without gaps.
 */
function selectPending<E>(
  sql: SqlStorage,
  dest: string,
  acked: number,
  parse: (v: unknown) => E | null,
): (E | Unread)[] {
  const out: (E | Unread)[] = [];
  let bytes = 0;
  for (const row of sql
    .exec<{ readonly seq: number; readonly event: string }>(
      "SELECT seq, event FROM replication_out WHERE dest = ? AND seq > ? ORDER BY seq LIMIT ?",
      dest,
      acked,
      MAX_DELIVER_EVENTS,
    )
    .toArray()) {
    bytes += row.event.length;
    if (out.length > 0 && bytes > MAX_DELIVER_BYTES) break;
    const stored: unknown = JSON.parse(row.event);
    const event = parse(stored);
    if (event === null)
      console.error("replication: an unreadable row", dest, row.seq);
    out.push(event ?? { ...(isObject(stored) ? stored : {}), seq: row.seq });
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
