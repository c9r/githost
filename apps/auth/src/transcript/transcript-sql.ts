// The transcript aspect's DO SQL (migrations/transcript/0001-initial.sql), at an agent's own
// object. Ported from the gateway's src/runners/transcripts-sql.ts, keyed by account ids. Every
// statement reads by a key or an index, or a page; the retention reads join the session aspect's
// Session row for when a transcript's session ended, and whether the record still keeps it.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/transcript/0001-initial.sql";
import migration0002 from "../../migrations/transcript/0002-whole.sql";
import migration0003 from "../../migrations/transcript/0003-tail.sql";
import migration0004 from "../../migrations/transcript/0004-deleted.sql";
import * as Transcript from "./transcript.ts";

/** The transcript aspect's migrations, spread into the Domain's list. Append only. */
const transcriptMigrations: readonly Migration[] = [
  { aspect: "transcript", version: 1, name: "initial", sql: migration0001 },
  { aspect: "transcript", version: 2, name: "whole", sql: migration0002 },
  { aspect: "transcript", version: 3, name: "tail", sql: migration0003 },
  { aspect: "transcript", version: 4, name: "deleted", sql: migration0004 },
];

const COLUMNS =
  "accountId, session, bytes, keptFrom, parts, finalAt, keepDays, runFrom, deletedAt";
const PART_COLUMNS = "start, length, objectKey";

function selectTranscript(
  sql: SqlStorage,
  ref: Transcript.Ref,
): Transcript.Val | undefined {
  return sql
    .exec<Transcript.Val>(
      "SELECT " +
        COLUMNS +
        " FROM Transcript WHERE accountId = ? AND session = ?",
      ref.accountId,
      ref.session,
    )
    .toArray()[0];
}

/** A key to delete from R2 once `after` passes. */
function markGone(
  sql: SqlStorage,
  accountId: number,
  objectKey: string,
  after: number,
): void {
  sql
    .exec(
      "INSERT INTO TranscriptGone (accountId, objectKey, after) VALUES (?, ?, ?) " +
        "ON CONFLICT (accountId, objectKey) DO NOTHING RETURNING objectKey",
      accountId,
      objectKey,
      after,
    )
    .toArray();
}

/**
 * Record an append whose bytes are in R2 (none for an empty closing one), checked first by the
 * caller in this transaction. Past MAX_BYTES kept, the oldest parts go (DROP_PER_APPEND at most):
 * how many did.
 */
function appendPart(
  sql: SqlStorage,
  ref: Transcript.Ref,
  part: Transcript.Part,
  final: boolean,
  now: number,
): number {
  if (part.length > 0)
    sql
      .exec(
        "INSERT INTO TranscriptPart (accountId, session, " +
          PART_COLUMNS +
          ") VALUES (?, ?, ?, ?, ?) RETURNING start",
        ref.accountId,
        ref.session,
        part.start,
        part.length,
        part.objectKey,
      )
      .toArray();
  const t = sql
    .exec<Transcript.Val>(
      "INSERT INTO Transcript (" +
        COLUMNS +
        ") VALUES (?, ?, ?, 0, ?, ?, NULL, 0, NULL) ON CONFLICT (accountId, session) DO UPDATE SET " +
        "bytes = bytes + excluded.bytes, parts = parts + excluded.parts, finalAt = excluded.finalAt " +
        "RETURNING " +
        COLUMNS,
      ref.accountId,
      ref.session,
      part.length,
      part.length > 0 ? 1 : 0,
      final ? now : null,
    )
    .one();
  // Keep the newest MAX_BYTES: the oldest parts go, their keys to the gone list.
  const end = t.bytes;
  let keptFrom = t.keptFrom;
  let dropped = 0;
  for (const p of sql
    .exec<Transcript.Part>(
      "SELECT " +
        PART_COLUMNS +
        " FROM TranscriptPart WHERE accountId = ? AND session = ? ORDER BY start LIMIT ?",
      ref.accountId,
      ref.session,
      Transcript.DROP_PER_APPEND,
    )
    .toArray()) {
    if (end - keptFrom <= Transcript.MAX_BYTES) break;
    markGone(sql, ref.accountId, p.objectKey, now + Transcript.GONE_GRACE_MS);
    sql
      .exec(
        "DELETE FROM TranscriptPart WHERE accountId = ? AND session = ? AND start = ? RETURNING start",
        ref.accountId,
        ref.session,
        p.start,
      )
      .toArray();
    keptFrom = p.start + p.length;
    dropped++;
  }
  if (dropped > 0)
    sql
      .exec(
        "UPDATE Transcript SET keptFrom = ?, parts = parts - ? WHERE accountId = ? AND session = ? " +
          "RETURNING session",
        keptFrom,
        dropped,
        ref.accountId,
        ref.session,
      )
      .toArray();
  return dropped;
}

/** The part holding byte `from`, or the first after it; undefined past the end. */
function selectPartAt(
  sql: SqlStorage,
  ref: Transcript.Ref,
  from: number,
): Transcript.Part | undefined {
  return sql
    .exec<Transcript.Part>(
      "SELECT " +
        PART_COLUMNS +
        " FROM TranscriptPart WHERE accountId = ? AND session = ? AND start + length > ? " +
        "ORDER BY start LIMIT 1",
      ref.accountId,
      ref.session,
      from,
    )
    .toArray()[0];
}

/**
 * A transcript let go, a page at a time: its first `limit` parts' keys to the gone list and their
 * rows deleted (its keptFrom moved past them), and once no part is left, its row too, unless it's
 * to be `kept` (deleted for good while its session is kept: its row refuses what comes later), when
 * its whole goes and the row stays, holding nothing. How many keys moved: at most `limit`, so one
 * pass's transaction stays small however many parts it has.
 */
function dropTranscript(
  sql: SqlStorage,
  ref: Transcript.Ref,
  after: number,
  limit: number,
  kept = false,
): number {
  const page = sql
    .exec<{ n: number; last: number | null; end: number | null }>(
      "SELECT count(*) AS n, max(start) AS last, max(start + length) AS end FROM " +
        "(SELECT start, length FROM TranscriptPart WHERE accountId = ? AND session = ? " +
        "ORDER BY start LIMIT ?)",
      ref.accountId,
      ref.session,
      limit,
    )
    .one();
  if (page.last !== null && page.end !== null) {
    sql
      .exec(
        "INSERT INTO TranscriptGone (accountId, objectKey, after) SELECT accountId, objectKey, ? " +
          "FROM TranscriptPart WHERE accountId = ? AND session = ? AND start <= ? " +
          "ON CONFLICT (accountId, objectKey) DO NOTHING RETURNING objectKey",
        after,
        ref.accountId,
        ref.session,
        page.last,
      )
      .toArray();
    sql
      .exec(
        "DELETE FROM TranscriptPart WHERE accountId = ? AND session = ? AND start <= ? RETURNING start",
        ref.accountId,
        ref.session,
        page.last,
      )
      .toArray();
  }
  const left =
    sql
      .exec(
        "SELECT start FROM TranscriptPart WHERE accountId = ? AND session = ? LIMIT 1",
        ref.accountId,
        ref.session,
      )
      .toArray().length > 0;
  if (left || kept)
    sql
      .exec(
        "UPDATE Transcript SET keptFrom = max(keptFrom, ?), parts = parts - ? " +
          "WHERE accountId = ? AND session = ? RETURNING session",
        page.end ?? 0,
        page.n,
        ref.accountId,
        ref.session,
      )
      .toArray();
  if (!left && kept) {
    sql
      .exec(
        "DELETE FROM TranscriptTail WHERE accountId = ? AND session = ? RETURNING session",
        ref.accountId,
        ref.session,
      )
      .toArray();
    dropWhole(sql, ref, after);
  } else if (!left) {
    sql
      .exec(
        "DELETE FROM Transcript WHERE accountId = ? AND session = ? RETURNING session",
        ref.accountId,
        ref.session,
      )
      .toArray();
    sql
      .exec(
        "DELETE FROM TranscriptTail WHERE accountId = ? AND session = ? RETURNING session",
        ref.accountId,
        ref.session,
      )
      .toArray();
    // Its whole object goes with it, a grace later like its parts.
    dropWhole(sql, ref, after);
  }
  return page.n;
}

/**
 * Deleted for good by `by`: its row marked (made, holding nothing, where nothing came yet, so what
 * comes later is still refused), its merge no longer due, and its whole let go after `after`. Its
 * parts go at the next retention pass. False when it already was.
 */
function markDeleted(
  sql: SqlStorage,
  ref: Transcript.Ref,
  by: number,
  now: number,
  after: number,
): boolean {
  const marked =
    sql
      .exec(
        "INSERT INTO Transcript (accountId, session, bytes, keptFrom, parts, finalAt, keepDays, " +
          "runFrom, mergeDue, deletedAt, deletedBy) VALUES (?, ?, 0, 0, 0, NULL, NULL, 0, 0, ?, ?) " +
          "ON CONFLICT (accountId, session) DO UPDATE SET deletedAt = excluded.deletedAt, " +
          "deletedBy = excluded.deletedBy, mergeDue = 0 WHERE deletedAt IS NULL RETURNING session",
        ref.accountId,
        ref.session,
        now,
        by,
      )
      .toArray().length > 0;
  if (marked) dropWhole(sql, ref, after);
  return marked;
}

/** The transcript's last bytes as stored, if they end at `at`; empty otherwise. */
function selectTail(
  sql: SqlStorage,
  ref: Transcript.Ref,
  at: number,
): Uint8Array {
  const row = sql
    .exec<{ tail: ArrayBuffer }>(
      "SELECT tail FROM TranscriptTail WHERE accountId = ? AND session = ? AND endsAt = ?",
      ref.accountId,
      ref.session,
      at,
    )
    .toArray()[0];
  return row === undefined ? new Uint8Array(0) : new Uint8Array(row.tail);
}

/** Keep the transcript's last bytes as stored, ending at `endsAt`. */
function upsertTail(
  sql: SqlStorage,
  ref: Transcript.Ref,
  endsAt: number,
  tail: Uint8Array,
): void {
  sql
    .exec(
      "INSERT INTO TranscriptTail (accountId, session, endsAt, tail) VALUES (?, ?, ?, ?) " +
        "ON CONFLICT (accountId, session) DO UPDATE SET endsAt = excluded.endsAt, tail = excluded.tail " +
        "RETURNING session",
      ref.accountId,
      ref.session,
      endsAt,
      tail,
    )
    .toArray();
}

// ---- The whole transcript (program#390)

const WHOLE_COLUMNS =
  "accountId, session, keptFrom, upTo, objectKey, uploadId, done, etags, askedAt, readyAt, failed";

function selectWhole(
  sql: SqlStorage,
  ref: Transcript.Ref,
): Transcript.Whole | undefined {
  return sql
    .exec<Transcript.Whole>(
      "SELECT " +
        WHOLE_COLUMNS +
        " FROM TranscriptWhole WHERE accountId = ? AND session = ?",
      ref.accountId,
      ref.session,
    )
    .toArray()[0];
}

/** One whole being assembled, the oldest asked; undefined when none is. */
function selectWholeDue(
  sql: SqlStorage,
  accountId: number,
): Transcript.Whole | undefined {
  return sql
    .exec<Transcript.Whole>(
      "SELECT " +
        WHOLE_COLUMNS +
        " FROM TranscriptWhole WHERE accountId = ? AND readyAt IS NULL AND failed IS NULL " +
        "ORDER BY askedAt LIMIT 1",
      accountId,
    )
    .toArray()[0];
}

/** Let go of the session's whole, if it has one: its object to the gone list after `after`. */
function dropWhole(sql: SqlStorage, ref: Transcript.Ref, after: number): void {
  sql
    .exec(
      "INSERT INTO TranscriptGone (accountId, objectKey, after) SELECT accountId, objectKey, ? " +
        "FROM TranscriptWhole WHERE accountId = ? AND session = ? " +
        "ON CONFLICT (accountId, objectKey) DO NOTHING RETURNING objectKey",
      after,
      ref.accountId,
      ref.session,
    )
    .toArray();
  sql
    .exec(
      "DELETE FROM TranscriptWhole WHERE accountId = ? AND session = ? RETURNING session",
      ref.accountId,
      ref.session,
    )
    .toArray();
}

/** A new assembly of the session's whole, in place of any it had (let go after `after`). */
function startWhole(
  sql: SqlStorage,
  whole: Pick<
    Transcript.Whole,
    "accountId" | "session" | "keptFrom" | "upTo" | "objectKey" | "askedAt"
  >,
  after: number,
): void {
  dropWhole(sql, whole, after);
  sql.exec(
    "INSERT INTO TranscriptWhole (accountId, session, keptFrom, upTo, objectKey, askedAt) " +
      "VALUES (?, ?, ?, ?, ?, ?)",
    whole.accountId,
    whole.session,
    whole.keptFrom,
    whole.upTo,
    whole.objectKey,
    whole.askedAt,
  );
}

/** A step put: how far it's done, its upload and etags, and when it was complete (or null). */
function stepWhole(
  sql: SqlStorage,
  w: Pick<Transcript.Whole, "accountId" | "session" | "objectKey">,
  step: {
    readonly done: number;
    readonly uploadId: string | null;
    readonly etags: string;
    readonly readyAt: number | null;
  },
): boolean {
  return (
    sql
      .exec(
        "UPDATE TranscriptWhole SET done = ?, uploadId = ?, etags = ?, readyAt = ? " +
          "WHERE accountId = ? AND session = ? AND objectKey = ? RETURNING session",
        step.done,
        step.uploadId,
        step.etags,
        step.readyAt,
        w.accountId,
        w.session,
        w.objectKey,
      )
      .toArray().length > 0
  );
}

/** It can't be assembled: `why`. */
function failWhole(
  sql: SqlStorage,
  w: Pick<Transcript.Whole, "accountId" | "session" | "objectKey">,
  why: string,
): void {
  sql
    .exec(
      "UPDATE TranscriptWhole SET failed = ? WHERE accountId = ? AND session = ? AND objectKey = ? " +
        "RETURNING session",
      why,
      w.accountId,
      w.session,
      w.objectKey,
    )
    .toArray();
}

/** The parts holding bytes `from` to `to`, in order, `limit` at most. */
function selectPartsIn(
  sql: SqlStorage,
  ref: Transcript.Ref,
  from: number,
  to: number,
  limit: number,
): Transcript.Part[] {
  return sql
    .exec<Transcript.Part>(
      "SELECT " +
        PART_COLUMNS +
        " FROM TranscriptPart WHERE accountId = ? AND session = ? AND start < ? " +
        "AND start + length > ? ORDER BY start LIMIT ?",
      ref.accountId,
      ref.session,
      to,
      from,
      limit,
    )
    .toArray();
}

/** Set the assembly's mark; true when it wasn't set, so the caller queues the one message. */
function markWhole(sql: SqlStorage, accountId: number, now: number): boolean {
  return (
    sql
      .exec(
        "INSERT INTO TranscriptWholeMark (accountId, markedAt) VALUES (?, ?) " +
          "ON CONFLICT (accountId) DO NOTHING RETURNING accountId",
        accountId,
        now,
      )
      .toArray().length > 0
  );
}

function clearWholeMark(sql: SqlStorage, accountId: number): void {
  sql
    .exec(
      "DELETE FROM TranscriptWholeMark WHERE accountId = ? RETURNING accountId",
      accountId,
    )
    .toArray();
}

// ---- Merging

/** The first `limit` parts of the transcript's run (from `runFrom`), small or not, in order. */
function selectRun(
  sql: SqlStorage,
  ref: Transcript.Ref,
  runFrom: number,
  limit: number,
): Transcript.Part[] {
  return sql
    .exec<Transcript.Part>(
      "SELECT " +
        PART_COLUMNS +
        " FROM TranscriptPart WHERE accountId = ? AND session = ? AND start >= ? " +
        "ORDER BY start LIMIT ?",
      ref.accountId,
      ref.session,
      runFrom,
      limit,
    )
    .toArray();
}

/** Whether the transcript is due for a merge. */
function setMergeDue(sql: SqlStorage, ref: Transcript.Ref, due: boolean): void {
  sql
    .exec(
      "UPDATE Transcript SET mergeDue = ? WHERE accountId = ? AND session = ? RETURNING session",
      due ? 1 : 0,
      ref.accountId,
      ref.session,
    )
    .toArray();
}

/** A transcript due for a merge; undefined when none is. */
function selectMergeDue(
  sql: SqlStorage,
  accountId: number,
): string | undefined {
  return sql
    .exec<{ session: string }>(
      "SELECT session FROM Transcript WHERE accountId = ? AND mergeDue = 1 LIMIT 1",
      accountId,
    )
    .toArray()[0]?.session;
}

/** The run begins at `from` at the earliest: what's before it is settled. */
function settleRun(sql: SqlStorage, ref: Transcript.Ref, from: number): void {
  sql
    .exec(
      "UPDATE Transcript SET runFrom = max(runFrom, ?) WHERE accountId = ? AND session = ? " +
        "RETURNING session",
      from,
      ref.accountId,
      ref.session,
    )
    .toArray();
}

/**
 * The merge's object is in R2: if its parts are still the transcript's as planned, their rows become
 * the merged one's (the same bytes at the same offsets), their keys go to the gone list, and the
 * merged key comes off it. The run then begins past the merged part if it isn't small, and past
 * the plan's `settle` if it has one. False when the transcript
 * changed under it (its parts dropped or let go meanwhile): nothing changes, and the merged key
 * stays on the gone list. Call it in a transaction.
 */
function swapMerged(
  sql: SqlStorage,
  plan: Transcript.MergePlan,
  after: number,
): boolean {
  const { ref, parts, merged } = plan;
  const first = parts[0];
  const last = parts.at(-1);
  if (first === undefined || last === undefined) return false;
  const now = sql
    .exec<Transcript.Part>(
      "SELECT " +
        PART_COLUMNS +
        " FROM TranscriptPart WHERE accountId = ? AND session = ? AND start >= ? AND start <= ? " +
        "ORDER BY start",
      ref.accountId,
      ref.session,
      first.start,
      last.start,
    )
    .toArray();
  const keyOf = (p: Transcript.Part): string =>
    String(p.start) + ":" + String(p.length) + ":" + p.objectKey;
  if (now.map(keyOf).join("/") !== parts.map(keyOf).join("/")) return false;
  for (const p of parts) markGone(sql, ref.accountId, p.objectKey, after);
  sql
    .exec(
      "DELETE FROM TranscriptPart WHERE accountId = ? AND session = ? AND start >= ? AND start <= ? " +
        "RETURNING start",
      ref.accountId,
      ref.session,
      first.start,
      last.start,
    )
    .toArray();
  sql
    .exec(
      "INSERT INTO TranscriptPart (accountId, session, " +
        PART_COLUMNS +
        ") VALUES (?, ?, ?, ?, ?) RETURNING start",
      ref.accountId,
      ref.session,
      merged.start,
      merged.length,
      merged.objectKey,
    )
    .toArray();
  const settle = Math.max(
    merged.length >= Transcript.SMALL ? merged.start + merged.length : 0,
    plan.settle ?? 0,
  );
  sql
    .exec(
      "UPDATE Transcript SET parts = parts - ?, runFrom = max(runFrom, ?) " +
        "WHERE accountId = ? AND session = ? RETURNING session",
      parts.length - 1,
      settle,
      ref.accountId,
      ref.session,
    )
    .toArray();
  deleteGone(sql, ref.accountId, [merged.objectKey]);
  return true;
}

/**
 * Set the merge's wake mark. True when it was unset, so the caller enqueues the one
 * transcript/merge message.
 */
function markMerge(sql: SqlStorage, accountId: number, now: number): boolean {
  return (
    sql
      .exec(
        "INSERT INTO TranscriptMerge (accountId, markedAt) VALUES (?, ?) " +
          "ON CONFLICT (accountId) DO NOTHING RETURNING accountId",
        accountId,
        now,
      )
      .toArray().length > 0
  );
}

/** A new session's days, before its first append: 0 for none (nothing is taken), null never kept as a row. */
function insertKept(
  sql: SqlStorage,
  ref: Transcript.Ref,
  keepDays: number,
): void {
  sql.exec(
    "INSERT INTO Transcript (" +
      COLUMNS +
      ") VALUES (?, ?, 0, 0, 0, NULL, ?, 0, NULL)",
    ref.accountId,
    ref.session,
    keepDays,
  );
}

/** The transcript/merge message runs: its mark clears first. */
function clearMerge(sql: SqlStorage, accountId: number): void {
  sql
    .exec(
      "DELETE FROM TranscriptMerge WHERE accountId = ? RETURNING accountId",
      accountId,
    )
    .toArray();
}

/**
 * When a transcript's days pass. One that keeps none (0) holds no bytes, and its row is what refuses
 * a late append (taken for a day after the end): it stays the default's days, as any other.
 */
const EXPIRES =
  "s.endedAt + coalesce(nullif(t.keepDays, 0), " +
  String(Transcript.TRANSCRIPT_DAYS) +
  ") * " +
  String(Transcript.DAY_MS);

/** Whether a transcript is past its days (its session ended, and they passed), as SQL. */
const EXPIRED = "(s.endedAt IS NOT NULL AND " + EXPIRES + " <= ?)";

/**
 * Transcripts to let go now: their session's record is gone (pruned past KEEP_SESSIONS), or it
 * ended their days ago; or deleted for good with parts still held, which go with the row `kept`
 * while the session is (dropTranscript). A page.
 */
function selectDue(
  sql: SqlStorage,
  accountId: number,
  now: number,
  limit: number,
): { readonly session: string; readonly kept: boolean }[] {
  return sql
    .exec<{ session: string; kept: number }>(
      "SELECT t.session, s.id IS NOT NULL AND NOT " +
        EXPIRED +
        " AS kept FROM Transcript t LEFT JOIN Session s ON s.accountId = t.accountId " +
        "AND s.id = t.session WHERE t.accountId = ? AND (s.id IS NULL OR " +
        EXPIRED +
        " OR (t.deletedAt IS NOT NULL AND t.parts > 0)) LIMIT ?",
      now,
      accountId,
      now,
      limit,
    )
    .toArray()
    .map((r) => ({ session: r.session, kept: r.kept === 1 }));
}

/** When the next transcript falls due to go, by its session's end; null when none will. */
function nextExpiry(sql: SqlStorage, accountId: number): number | null {
  return sql
    .exec<{ at: number | null }>(
      "SELECT min(CASE WHEN s.id IS NULL OR (t.deletedAt IS NOT NULL AND t.parts > 0) THEN 0 " +
        "ELSE " +
        EXPIRES +
        " END) AS at FROM Transcript t LEFT JOIN Session s ON s.accountId = t.accountId " +
        "AND s.id = t.session WHERE t.accountId = ? AND (s.id IS NULL OR s.endedAt IS NOT NULL OR " +
        "(t.deletedAt IS NOT NULL AND t.parts > 0))",
      accountId,
    )
    .one().at;
}

/** Gone keys past their grace: a page. */
function selectGoneDue(
  sql: SqlStorage,
  accountId: number,
  now: number,
  limit: number,
): string[] {
  return sql
    .exec<{ objectKey: string }>(
      "SELECT objectKey FROM TranscriptGone WHERE accountId = ? AND after <= ? ORDER BY after LIMIT ?",
      accountId,
      now,
      limit,
    )
    .toArray()
    .map((r) => r.objectKey);
}

/** Gone keys, deleted from R2: off the list. */
function deleteGone(
  sql: SqlStorage,
  accountId: number,
  keys: readonly string[],
): void {
  if (keys.length === 0) return;
  sql
    .exec(
      "DELETE FROM TranscriptGone WHERE accountId = ? AND objectKey IN (SELECT value FROM json_each(?)) " +
        "RETURNING objectKey",
      accountId,
      JSON.stringify(keys),
    )
    .toArray();
}

/** When the next gone key's grace ends; null when there are none. */
function nextGone(sql: SqlStorage, accountId: number): number | null {
  return sql
    .exec<{ at: number | null }>(
      "SELECT min(after) AS at FROM TranscriptGone WHERE accountId = ?",
      accountId,
    )
    .one().at;
}

function selectRetention(
  sql: SqlStorage,
  accountId: number,
): Transcript.Retention | undefined {
  return sql
    .exec<Transcript.Retention>(
      "SELECT accountId, dueAt, generation FROM TranscriptRetention WHERE accountId = ?",
      accountId,
    )
    .toArray()[0];
}

function upsertRetention(sql: SqlStorage, mark: Transcript.Retention): void {
  sql
    .exec(
      "INSERT INTO TranscriptRetention (accountId, dueAt, generation) VALUES (?, ?, ?) " +
        "ON CONFLICT (accountId) DO UPDATE SET dueAt = excluded.dueAt, generation = excluded.generation " +
        "RETURNING accountId",
      mark.accountId,
      mark.dueAt,
      mark.generation,
    )
    .toArray();
}

function deleteRetention(sql: SqlStorage, accountId: number): void {
  sql
    .exec(
      "DELETE FROM TranscriptRetention WHERE accountId = ? RETURNING accountId",
      accountId,
    )
    .toArray();
}

export {
  selectTail,
  upsertTail,
  clearWholeMark,
  markDeleted,
  dropWhole,
  failWhole,
  markWhole,
  selectPartsIn,
  selectWhole,
  selectWholeDue,
  startWhole,
  stepWhole,
  transcriptMigrations as migrations,
  appendPart,
  insertKept,
  clearMerge,
  markMerge,
  selectMergeDue,
  selectRun,
  setMergeDue,
  settleRun,
  swapMerged,
  deleteGone,
  deleteRetention,
  dropTranscript,
  markGone,
  nextExpiry,
  nextGone,
  selectDue,
  selectGoneDue,
  selectPartAt,
  selectRetention,
  selectTranscript as select,
  upsertRetention,
};
