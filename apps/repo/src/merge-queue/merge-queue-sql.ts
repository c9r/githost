// The merge-queue aspect's tables (migrations/merge-queue). Only this module writes them.
import * as ActsSql from "../acts/acts-sql.ts";
import * as Acts from "../acts/acts.ts";
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/merge-queue/0001-merge-queue.sql";
import migration0002 from "../../migrations/merge-queue/0002-roots-log.sql";
import type * as Repo from "../repo/repo.ts";
import type * as MergeQueue from "./merge-queue.ts";

const mergeQueueMigrations: readonly Migration[] = [
  {
    aspect: "merge-queue",
    version: 1,
    name: "merge-queue",
    sql: migration0001,
  },
  {
    aspect: "merge-queue",
    version: 2,
    name: "roots-log",
    sql: migration0002,
  },
];

/** The most entries one base's queue holds (GitHub's own limit is larger; ours bounds every step). */
const MAX_ENTRIES = 100;

type EntryRow = {
  number: number;
  base: string;
  seq: number;
  head: string;
  state: MergeQueue.EntryState;
  enqueuerId: number;
  enqueuerOwnerId: number | null;
  act: number;
  jump: number;
  enqueuedAt: number;
  gen: number;
  attempts: number;
  groupBase: string | null;
  groupHead: string | null;
  groupRef: string | null;
  checksAt: number | null;
  stepAt: number | null;
};

const COLUMNS =
  "number, base, seq, head, state, enqueuer_id AS enqueuerId, enqueuer_owner_id AS enqueuerOwnerId, " +
  "act, jump, enqueued_at AS enqueuedAt, gen, attempts, group_base AS groupBase, group_head AS groupHead, " +
  "group_ref AS groupRef, checks_at AS checksAt, step_at AS stepAt";

function entryOf(r: EntryRow, by: Acts.Val): MergeQueue.Entry {
  return {
    number: r.number,
    base: r.base,
    seq: r.seq,
    head: r.head,
    state: r.state,
    enqueuer: { accountId: r.enqueuerId, ownerId: r.enqueuerOwnerId },
    by,
    jump: r.jump !== 0,
    enqueuedAt: r.enqueuedAt,
    gen: r.gen,
    attempts: r.attempts,
    groupBase: r.groupBase,
    groupHead: r.groupHead,
    groupRef: r.groupRef,
    checksAt: r.checksAt,
    stepAt: r.stepAt,
  };
}

/** `rows` with the acts that entered them: one read for them all. */
function entriesOf(
  sql: SqlStorage,
  rows: readonly EntryRow[],
): MergeQueue.Entry[] {
  const acts = ActsSql.selectMany(
    sql,
    rows.map((r) => r.act),
  );
  return rows.map((r) =>
    entryOf(r, acts.get(r.act) ?? { ...Acts.nobody, id: Acts.NOBODY }),
  );
}

function selectEntry(
  sql: SqlStorage,
  number: number,
): MergeQueue.Entry | undefined {
  const row = sql
    .exec<EntryRow>(
      "SELECT " + COLUMNS + " FROM merge_queue_entries WHERE number = ?",
      number,
    )
    .toArray()[0];
  return row === undefined
    ? undefined
    : entryOf(row, ActsSql.select(sql, row.act));
}

/** The pulls `accountId`, an agent, entered. At most MAX_ENTRIES rows a queue. */
function selectEnteredBy(sql: SqlStorage, accountId: number): number[] {
  return sql
    .exec<{ number: number }>(
      "SELECT number FROM merge_queue_entries WHERE enqueuer_id = ?",
      accountId,
    )
    .toArray()
    .map((r) => r.number);
}

/** A base's entries in order: at most MAX_ENTRIES, so every step over them is bounded. */
function selectBase(sql: SqlStorage, base: string): MergeQueue.Entry[] {
  const rows = sql
    .exec<EntryRow>(
      "SELECT " +
        COLUMNS +
        " FROM merge_queue_entries WHERE base = ? ORDER BY seq LIMIT ?",
      base,
      MAX_ENTRIES,
    )
    .toArray();
  return entriesOf(sql, rows);
}

/**
 * Where each of `numbers` stands in its base's queue (1 first), for those queued: one read over the
 * bases they're queued on, each at most MAX_ENTRIES entries.
 */
function selectPositions(
  sql: SqlStorage,
  numbers: readonly number[],
): (MergeQueue.Entry & { readonly position: number })[] {
  const rows = sql
    .exec<EntryRow & { position: number }>(
      "SELECT * FROM (SELECT " +
        COLUMNS +
        ", ROW_NUMBER() OVER (PARTITION BY base ORDER BY seq) AS position FROM merge_queue_entries " +
        "WHERE base IN (SELECT base FROM merge_queue_entries WHERE number IN (SELECT value FROM json_each(?)))) " +
        "WHERE number IN (SELECT value FROM json_each(?))",
      JSON.stringify(numbers),
      JSON.stringify(numbers),
    )
    .toArray();
  return entriesOf(sql, rows).map((e, i) => ({
    ...e,
    position: rows[i]?.position ?? 0,
  }));
}

/** The bases with a queue after `after`, by name (merge_queue_order): a protection change's page. */
function selectBasesAfter(
  sql: SqlStorage,
  after: string,
  limit: number,
): string[] {
  return sql
    .exec<{ base: string }>(
      "SELECT DISTINCT base FROM merge_queue_entries WHERE base > ? ORDER BY base LIMIT ?",
      after,
      limit,
    )
    .toArray()
    .map((r) => r.base);
}

/** The entries whose built group is at `oid` and not yet landing: what a check there settles. */
function selectGroupsAt(sql: SqlStorage, oid: Repo.Oid): MergeQueue.Entry[] {
  const rows = sql
    .exec<EntryRow>(
      "SELECT " +
        COLUMNS +
        " FROM merge_queue_entries WHERE group_head = ? AND state IN ('awaiting_checks', 'mergeable') LIMIT ?",
      oid,
      MAX_ENTRIES,
    )
    .toArray();
  return entriesOf(sql, rows);
}

function countBase(sql: SqlStorage, base: string): number {
  return sql
    .exec<{ n: number }>(
      "SELECT COUNT(*) AS n FROM merge_queue_entries WHERE base = ?",
      base,
    )
    .one().n;
}

/** The next seq: after the last, or before the first for a jump. */
function nextSeq(sql: SqlStorage, base: string, jump: boolean): number {
  const row = sql
    .exec<{ lo: number | null; hi: number | null }>(
      "SELECT MIN(seq) AS lo, MAX(seq) AS hi FROM merge_queue_entries WHERE base = ?",
      base,
    )
    .one();
  if (jump) return (row.lo ?? 1) - 1;
  return (row.hi ?? 0) + 1;
}

interface Insert {
  readonly number: number;
  readonly base: string;
  readonly seq: number;
  readonly head: Repo.Oid;
  readonly enqueuer: Repo.Actor;
  readonly act: Acts.Def;
  readonly jump: boolean;
  readonly at: Repo.Millis;
}

function insertEntry(sql: SqlStorage, e: Insert): void {
  sql.exec(
    "INSERT INTO merge_queue_entries (number, base, seq, head, state, enqueuer_id, enqueuer_owner_id, act, jump, enqueued_at) " +
      "VALUES (?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?)",
    e.number,
    e.base,
    e.seq,
    e.head,
    e.enqueuer.accountId,
    e.enqueuer.ownerId,
    ActsSql.put(sql, e.act),
    e.jump ? 1 : 0,
    e.at,
  );
}

function deleteEntry(sql: SqlStorage, number: number): void {
  sql.exec("DELETE FROM merge_queue_entries WHERE number = ?", number);
}

/** queued → building, on `onto`, at its current gen. Whether it was still queued at `gen`. */
function markBuilding(
  sql: SqlStorage,
  number: number,
  gen: number,
  onto: Repo.Oid,
  at: number,
): boolean {
  return (
    sql.exec(
      "UPDATE merge_queue_entries SET state = 'building', group_base = ?, step_at = ? " +
        "WHERE number = ? AND gen = ? AND state = 'queued'",
      onto,
      at,
      number,
      gen,
    ).rowsWritten > 0
  );
}

/** The entry merges this head from now on; its group, if any, is the caller's to rebuild. */
function setHead(sql: SqlStorage, number: number, head: Repo.Oid): void {
  sql.exec(
    "UPDATE merge_queue_entries SET head = ? WHERE number = ?",
    head,
    number,
  );
}

/** building → awaiting_checks with its group. Whether it was still building at `gen`. */
function markBuilt(
  sql: SqlStorage,
  number: number,
  gen: number,
  group: { readonly head: Repo.Oid; readonly ref: string },
  at: number,
): boolean {
  return (
    sql.exec(
      "UPDATE merge_queue_entries SET state = 'awaiting_checks', group_head = ?, group_ref = ?, checks_at = ?, attempts = 0 " +
        "WHERE number = ? AND gen = ? AND state = 'building'",
      group.head,
      group.ref,
      at,
      number,
      gen,
    ).rowsWritten > 0
  );
}

/** A failed build: one more attempt, and back to queued so the next schedule retries it. */
function markBuildFailed(sql: SqlStorage, number: number, gen: number): void {
  sql.exec(
    "UPDATE merge_queue_entries SET state = 'queued', attempts = attempts + 1, group_base = NULL, step_at = NULL " +
      "WHERE number = ? AND gen = ? AND state = 'building'",
    number,
    gen,
  );
}

/** Set the state, guarded by gen and the state it must be in. Whether it changed. */
function setState(
  sql: SqlStorage,
  number: number,
  gen: number,
  from: MergeQueue.EntryState,
  to: MergeQueue.EntryState,
  stepAt: number | null,
): boolean {
  return (
    sql.exec(
      "UPDATE merge_queue_entries SET state = ?, step_at = COALESCE(?, step_at) " +
        "WHERE number = ? AND gen = ? AND state = ?",
      to,
      stepAt,
      number,
      gen,
      from,
    ).rowsWritten > 0
  );
}

/**
 * A step goes again (a stalled one from the tick, counted toward its attempts; or a landing that
 * waited on mergeability, not counted), guarded by gen.
 */
function retryStep(
  sql: SqlStorage,
  number: number,
  gen: number,
  at: number,
  counted = true,
): void {
  sql.exec(
    "UPDATE merge_queue_entries SET step_at = ?, attempts = attempts + ? WHERE number = ? AND gen = ?",
    at,
    counted ? 1 : 0,
    number,
    gen,
  );
}

/**
 * Every entry of `base` from `seq` back (all of them when null) that had a group goes back to
 * queued at a new gen: one statement, whatever the queue's length. Answers the group refs dropped.
 */
function invalidate(
  sql: SqlStorage,
  base: string,
  fromSeq: number | null,
): { readonly ref: string; readonly oid: Repo.Oid }[] {
  const from = fromSeq ?? Number.MIN_SAFE_INTEGER;
  const refs = sql
    .exec<{ ref: string; oid: string }>(
      "SELECT group_ref AS ref, group_head AS oid FROM merge_queue_entries " +
        "WHERE base = ? AND seq >= ? AND group_ref IS NOT NULL AND group_head IS NOT NULL LIMIT ?",
      base,
      from,
      MAX_ENTRIES,
    )
    .toArray();
  sql.exec(
    "UPDATE merge_queue_entries SET state = 'queued', gen = gen + 1, attempts = 0, group_base = NULL, " +
      "group_head = NULL, group_ref = NULL, checks_at = NULL, step_at = NULL " +
      "WHERE base = ? AND seq >= ? AND state != 'queued'",
    base,
    from,
  );
  return refs;
}

// ---- the tick's mark ----

/** Schedule `base`'s tick at `due` unless one is due sooner. Whether to enqueue a tick message. */
function armTick(
  sql: SqlStorage,
  base: string,
  due: number,
  now: number,
): boolean {
  const prior = sql
    .exec<{ due: number }>(
      "SELECT due FROM merge_queue_ticks WHERE base = ?",
      base,
    )
    .toArray()[0];
  // A mark already due in the past stands for a tick that may never come (it threw and was
  // dropped after its retries), so it never blocks a new one; one still ahead covers `due`.
  if (prior !== undefined && prior.due <= due && prior.due >= now) return false;
  sql.exec(
    "INSERT INTO merge_queue_ticks (base, due) VALUES (?, ?) ON CONFLICT (base) DO UPDATE SET due = excluded.due",
    base,
    due,
  );
  return true;
}

/** The tick for `base` ran: its mark goes, so the next deadline arms a new one. */
function clearTick(sql: SqlStorage, base: string): void {
  sql.exec("DELETE FROM merge_queue_ticks WHERE base = ?", base);
}

/** Whether the tick that's due for `base` is the one at `due` (an earlier one superseded it). */
function tickDue(sql: SqlStorage, base: string, due: number): boolean {
  return (
    sql
      .exec<{ due: number }>(
        "SELECT due FROM merge_queue_ticks WHERE base = ?",
        base,
      )
      .toArray()[0]?.due === due
  );
}

export type { Insert, EntryRow as Row };
/**
 * What the merge queue keeps reachable (reclaim's roots, packs/reclaim-ops.ts): each entry's head,
 * and its group's base and built commit. (`base` is a branch name, which the refs cover.) SELECTs of
 * `oid` that reclaim runs inside its own SQL.
 */
const ROOTS: readonly string[] = [
  "SELECT rowid AS k, head AS oid FROM merge_queue_entries",
  "SELECT rowid AS k, group_base AS oid FROM merge_queue_entries WHERE group_base IS NOT NULL",
  "SELECT rowid AS k, group_head AS oid FROM merge_queue_entries WHERE group_head IS NOT NULL",
];

export {
  ROOTS,
  mergeQueueMigrations as migrations,
  MAX_ENTRIES,
  selectEntry,
  selectEnteredBy,
  selectBase,
  selectPositions,
  selectBasesAfter,
  selectGroupsAt,
  countBase,
  nextSeq,
  insertEntry,
  deleteEntry,
  markBuilding,
  markBuilt,
  setHead,
  markBuildFailed,
  setState,
  retryStep,
  invalidate,
  armTick,
  clearTick,
  tickDue,
};
