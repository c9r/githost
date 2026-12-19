// The stream aspect's DO SQL: StreamEvent and its one-row StreamCursor. Every statement is by
// primary key or a seq range bounded by MAX_DELIVER.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import type { Ingest } from "@githost/repo/tenant";
import migration0001 from "../../migrations/stream/0001-initial.sql";
import * as Stream from "./stream.ts";

/** The stream aspect's migrations, spread into the Domain's list. Append only. */
const streamMigrations: readonly Migration[] = [
  { aspect: "stream", version: 1, name: "initial", sql: migration0001 },
];

function selectCursor(sql: SqlStorage): Stream.Cursor {
  const row = sql
    .exec<{
      lastSeq: number;
      acked: number;
      dueAt: number | null;
    }>("SELECT lastSeq, acked, dueAt FROM StreamCursor WHERE id = 1")
    .one();
  return { lastSeq: row.lastSeq, acked: row.acked, dueAt: row.dueAt };
}

/** Number `fact` and keep it: its seq. */
function appendEvent(sql: SqlStorage, fact: Stream.Fact, at: number): number {
  const { lastSeq } = sql
    .exec<{ lastSeq: number }>(
      "UPDATE StreamCursor SET lastSeq = lastSeq + 1 WHERE id = 1 RETURNING lastSeq",
    )
    .one();
  sql
    .exec(
      "INSERT INTO StreamEvent (seq, event) VALUES (?, ?) RETURNING seq",
      lastSeq,
      JSON.stringify({ ...fact, seq: lastSeq, at }),
    )
    .one();
  return lastSeq;
}

/** The events after `acked`, in seq order, at most MAX_DELIVER. */
function selectPending(sql: SqlStorage, acked: number): Ingest.AccountEvent[] {
  return sql
    .exec<{ event: string }>(
      "SELECT event FROM StreamEvent WHERE seq > ? ORDER BY seq LIMIT ?",
      acked,
      Stream.MAX_DELIVER,
    )
    .toArray()
    .map((row) => parseEvent(row.event));
}

const EVENT_TYPES: ReadonlySet<string> = new Set<Ingest.AccountEvent["type"]>([
  "account/created",
  "account/renamed",
  "account/profile",
  "account/deleted",
  "account/plan",
  "account/caps",
  "account/revoked",
  "account/retired",
  "account/grant",
  "account/chain",
  "account/session",
  "account/run",
  "account/spend",
  "account/model",
  "account/goal",
  "account/machine",
]);

/**
 * A stored event is one: appendEvent wrote it from a typed Fact, so its envelope is what's checked
 * here, and its fields are the ones its type was written with.
 */
function isStoredEvent(value: unknown): value is Ingest.AccountEvent {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof Reflect.get(value, "seq") === "number" &&
    typeof Reflect.get(value, "at") === "number" &&
    typeof Reflect.get(value, "accountId") === "number" &&
    EVENT_TYPES.has(String(Reflect.get(value, "type")))
  );
}

function parseEvent(text: string): Ingest.AccountEvent {
  const value: unknown = JSON.parse(text);
  if (!isStoredEvent(value)) throw new Error("stream event: malformed row");
  return value;
}

/**
 * The Tenant has applied every event up to `acked`: move the cursor (never back) and prune them.
 * The new acked, as the cursor now holds it.
 */
function ackThrough(sql: SqlStorage, acked: number): number {
  const row = sql
    .exec<{ acked: number }>(
      "UPDATE StreamCursor SET acked = max(acked, min(?, lastSeq)) WHERE id = 1 RETURNING acked",
      acked,
    )
    .one();
  sql
    .exec("DELETE FROM StreamEvent WHERE seq <= ? RETURNING seq", row.acked)
    .toArray();
  return row.acked;
}

/** The oldest event still held, or undefined when none is. */
function selectOldestSeq(sql: SqlStorage): number | undefined {
  return sql
    .exec<{ seq: number }>("SELECT seq FROM StreamEvent ORDER BY seq LIMIT 1")
    .toArray()[0]?.seq;
}

/** Set (or clear, with null) when the queued delivery is due. */
function setDue(sql: SqlStorage, dueAt: number | null): void {
  sql
    .exec("UPDATE StreamCursor SET dueAt = ? WHERE id = 1 RETURNING id", dueAt)
    .one();
}

export {
  ackThrough,
  appendEvent,
  selectCursor,
  selectOldestSeq,
  selectPending,
  setDue,
  streamMigrations as migrations,
};
