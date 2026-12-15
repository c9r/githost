// The views aspect's tables (migrations/views): a home's sources and its receive cursors, and a
// sender's outbox and its cursors. Every statement is by key or a bounded seq range, and every write
// runs in the caller's transaction.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../../migrations/views/0001-views.sql";
import type * as Reach from "../reach/reach.ts";
import type * as Views from "./views.ts";

const viewsMigrations: readonly Migration[] = [
  { aspect: "views", version: 1, name: "views", sql: migration0001 },
];

// ---- a home's sources ----

type SourceRow = {
  readonly sourceId: number;
  readonly role: Reach.MemberRole | null;
  readonly sig: string | null;
  readonly epoch: number;
};

/** An account's sources, by id: at most `limit`. */
function selectSources(
  sql: SqlStorage,
  accountId: number,
  limit: number,
): SourceRow[] {
  return sql
    .exec<SourceRow>(
      "SELECT source_id AS sourceId, role, sig, epoch FROM sources WHERE account_id = ? " +
        "ORDER BY source_id LIMIT ?",
      accountId,
      limit,
    )
    .toArray();
}

/** A source gained or its role changed: what it signed before no longer holds, so it's cleared. */
function putSource(
  sql: SqlStorage,
  accountId: number,
  sourceId: number,
  role: Reach.MemberRole | null,
): void {
  sql
    .exec(
      "INSERT INTO sources (account_id, source_id, role, sig, epoch) VALUES (?, ?, ?, NULL, 0) " +
        "ON CONFLICT (account_id, source_id) DO UPDATE SET role = excluded.role, sig = NULL, " +
        "epoch = 0 RETURNING source_id",
      accountId,
      sourceId,
      role,
    )
    .toArray();
}

function removeSource(
  sql: SqlStorage,
  accountId: number,
  sourceId: number,
): void {
  sql
    .exec(
      "DELETE FROM sources WHERE account_id = ? AND source_id = ? RETURNING source_id",
      accountId,
      sourceId,
    )
    .toArray();
}

/** Record what a source answered after a miss; false when the account doesn't read that source. */
function setSignature(
  sql: SqlStorage,
  accountId: number,
  sourceId: number,
  put: Views.SourcePut,
): boolean {
  return (
    sql
      .exec(
        "UPDATE sources SET sig = ?, epoch = ? WHERE account_id = ? AND source_id = ? RETURNING source_id",
        put.sig,
        put.epoch,
        accountId,
        sourceId,
      )
      .toArray().length > 0
  );
}

/** How far a sender's items are applied here: 0 before any. */
function selectApplied(sql: SqlStorage, from: number): number {
  return (
    sql
      .exec<{ readonly applied: number }>(
        "SELECT applied FROM views_in WHERE from_tenant = ?",
        from,
      )
      .toArray()[0]?.applied ?? 0
  );
}

function setApplied(sql: SqlStorage, from: number, applied: number): void {
  sql
    .exec(
      "INSERT INTO views_in (from_tenant, applied) VALUES (?, ?) " +
        "ON CONFLICT (from_tenant) DO UPDATE SET applied = excluded.applied RETURNING applied",
      from,
      applied,
    )
    .toArray();
}

// ---- a sender's outbox ----

type CursorRow = {
  readonly home: number;
  readonly lastSeq: number;
  readonly acked: number;
  readonly dueAt: number | null;
};

function selectCursor(sql: SqlStorage, home: number): CursorRow | undefined {
  return sql
    .exec<CursorRow>(
      "SELECT home, last_seq AS lastSeq, acked, due_at AS dueAt FROM views_cursor WHERE home = ?",
      home,
    )
    .toArray()[0];
}

/** Append an item to `home`'s outbox: its seq. */
function append(sql: SqlStorage, home: number, item: Views.Item): number {
  const seq = sql
    .exec<{ readonly lastSeq: number }>(
      "INSERT INTO views_cursor (home, last_seq, acked) VALUES (?, 1, 0) " +
        "ON CONFLICT (home) DO UPDATE SET last_seq = last_seq + 1 RETURNING last_seq AS lastSeq",
      home,
    )
    .one().lastSeq;
  sql
    .exec(
      "INSERT INTO views_out (home, seq, item) VALUES (?, ?, ?) RETURNING seq",
      home,
      seq,
      JSON.stringify(item),
    )
    .toArray();
  return seq;
}

/** `home`'s items after `acked`, in order: at most `limit`, each with its seq. */
function selectPending(
  sql: SqlStorage,
  home: number,
  acked: number,
  limit: number,
): { readonly seq: number; readonly item: string }[] {
  return sql
    .exec<{ readonly seq: number; readonly item: string }>(
      "SELECT seq, item FROM views_out WHERE home = ? AND seq > ? ORDER BY seq LIMIT ?",
      home,
      acked,
      limit,
    )
    .toArray();
}

/** Ack through `seq`: its items go. The new acked. */
function ackThrough(sql: SqlStorage, home: number, seq: number): number {
  sql
    .exec(
      "DELETE FROM views_out WHERE home = ? AND seq <= ? RETURNING seq",
      home,
      seq,
    )
    .toArray();
  return sql
    .exec<{ readonly acked: number }>(
      "UPDATE views_cursor SET acked = MAX(acked, ?) WHERE home = ? RETURNING acked",
      seq,
      home,
    )
    .one().acked;
}

function setDue(sql: SqlStorage, home: number, dueAt: number | null): void {
  sql
    .exec(
      "UPDATE views_cursor SET due_at = ? WHERE home = ? RETURNING home",
      dueAt,
      home,
    )
    .toArray();
}

/** A home that's gone: its outbox and cursor go. */
function dropHome(sql: SqlStorage, home: number): void {
  sql
    .exec("DELETE FROM views_out WHERE home = ? RETURNING seq", home)
    .toArray();
  sql
    .exec("DELETE FROM views_cursor WHERE home = ? RETURNING home", home)
    .toArray();
}

export type { CursorRow, SourceRow };
export {
  viewsMigrations as migrations,
  ackThrough,
  append,
  dropHome,
  putSource,
  removeSource,
  selectApplied,
  selectCursor,
  selectPending,
  selectSources,
  setApplied,
  setDue,
  setSignature,
};
