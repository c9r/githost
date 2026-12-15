// A session's transcript (program projects/runner/issues/transcripts.md): the runner appends it
// by offset, so a retry repeats nothing, and closes it at the end. The bytes are R2 objects, one
// per append, keyed by the agent, the session and where the part starts; the Account DO keeps
// the parts, so a read is one call here and a page of R2 gets.
//
// The runner appends at product's cadence (each turn's end, every 30 s in a long one), so a
// session that lives for weeks makes tens of thousands of small appends. Storage folds them: when
// MERGE_AT small parts end the transcript in a row, an alarm turn merges the first MERGE_PARTS of
// them into one object (≤ 9 subrequests), so the parts stay about bytes / SMALL however long the
// session runs. Past MAX_BYTES the oldest parts go, so the newest are always kept. Parts that go
// (merged, dropped, or their session pruned by the record) are deleted from R2 by a retention
// pass a batch at a time, GONE_GRACE_MS later, so a read that listed them still finds them.
import type { R2Bucket, SqlStorage } from "@cloudflare/workers-types";
import transcripts0001 from "../../migrations/transcripts/0001-transcripts.sql";
import transcripts0002 from "../../migrations/transcripts/0002-merge.sql";
import transcripts0003 from "../../migrations/transcripts/0003-keep-days.sql";

export const migrations = [
  {
    aspect: "transcripts",
    version: 1,
    name: "transcripts",
    sql: transcripts0001,
  },
  { aspect: "transcripts", version: 2, name: "merge", sql: transcripts0002 },
  {
    aspect: "transcripts",
    version: 3,
    name: "keep-days",
    sql: transcripts0003,
  },
];

/** Days a transcript is kept after its session ends, unless its session says otherwise. */
export const TRANSCRIPT_DAYS = 90;
const DAY_MS = 24 * 3600_000;
/** Transcripts one expiry pass deletes. */
const EXPIRE_PER_PASS = 10;

/** One append at most: the runner sends 4 MiB pieces. */
export const MAX_PIECE = 4 << 20;
/** The bytes kept of a transcript: past this, its oldest parts go. */
export const MAX_BYTES = 512 << 20;
/** Parts at most: a guard; merging keeps a transcript far below it. */
export const MAX_PARTS = 20_000;
/** A transcript stays open this long after its session ends, for the runner's last appends. */
export const OPEN_AFTER_END_MS = 24 * 3600_000;
/** Parts one read returns at most: a page, and where to read on. */
export const PAGE_PARTS = 8;
/** Bytes one read returns at most, whatever `limit` asks: a page is bounded, never the whole. */
export const PAGE_BYTES = 1 << 20;
/** Keys one retention pass deletes from R2 (one batched delete takes ≤ 1,000). */
export const GONE_PER_PASS = 1000;
/** A gone part's key outlives it this long, for reads that listed it. */
export const GONE_GRACE_MS = 5 * 60_000;
/** A part smaller than this is worth merging. */
export const SMALL = 512 << 10;
/** Small parts at the end in a row that ask for a merge, and how many one merge folds. */
export const MERGE_AT = 16;
export const MERGE_PARTS = 8;
/** Parts dropped from the front at most per append, to keep MAX_BYTES. */
const DROP_PER_APPEND = 64;
/** Pruned sessions one start moves to the gone list. */
const PRUNE_SESSIONS = 10;

export interface Part {
  readonly start: number;
  readonly length: number;
  readonly merged: boolean;
}

/** The R2 key of a session's part: by where it starts, and for a merge, where it ends too. */
export const partKey = (agent: string, session: string, p: Part) => {
  const at = (n: number) => String(n).padStart(16, "0");
  return `transcripts/${agent.toLowerCase()}/${session}/${at(p.start)}${p.merged ? `-${at(p.start + p.length)}` : ""}`;
};

export interface Transcript {
  /** Where it ends: every byte ever appended. */
  readonly bytes: number;
  /** The first byte still kept. */
  readonly keptFrom: number;
  readonly parts: number;
  readonly run: number;
  readonly finalAt: number | null;
  /** Its program keeps no transcripts (`transcripts: off`): nothing is taken. */
  readonly off: boolean;
}

type PartDb = { start: number; length: number; merged: number };
const partOf = (r: PartDb): Part => ({
  start: r.start,
  length: r.length,
  merged: r.merged !== 0,
});

export function get(sql: SqlStorage, session: string): Transcript {
  const r = sql
    .exec<{
      bytes: number;
      kept_from: number;
      parts: number;
      run: number;
      final_at: number | null;
      keep_days: number | null;
    }>(
      "SELECT bytes, kept_from, parts, run, final_at, keep_days FROM transcripts WHERE session = ?",
      session,
    )
    .toArray()[0];
  return r === undefined
    ? { bytes: 0, keptFrom: 0, parts: 0, run: 0, finalAt: null, off: false }
    : {
        bytes: r.bytes,
        keptFrom: r.kept_from,
        parts: r.parts,
        run: r.run,
        finalAt: r.final_at,
        off: r.keep_days === 0,
      };
}

export type Refusal = "closed" | "too-big";

/** May `length` bytes go at `start`? `have` when start isn't where the transcript ends. */
export function check(
  t: Transcript,
  start: number,
  length: number,
): { ok: true } | { have: number } | { refused: Refusal } {
  if (t.finalAt !== null || t.off) return { refused: "closed" };
  if (start !== t.bytes) return { have: t.bytes };
  if (length > MAX_PIECE || (length > 0 && t.parts >= MAX_PARTS))
    return { refused: "too-big" };
  return { ok: true };
}

/** Put a part's key on the gone list, to be deleted from R2 after the grace. */
function gone(sql: SqlStorage, key: string, now: number): void {
  sql.exec(
    "INSERT OR IGNORE INTO transcript_gone (key, after) VALUES (?, ?)",
    key,
    now + GONE_GRACE_MS,
  );
}

/**
 * Record an append whose bytes are in R2 (none for an empty closing append). Past MAX_BYTES kept,
 * the oldest parts go. `gone`: whether any did (the retention pass has work).
 */
export function append(
  sql: SqlStorage,
  agent: string,
  session: string,
  start: number,
  length: number,
  final: boolean,
  now: number,
): { ok: true; gone: boolean } | { have: number } | { refused: Refusal } {
  const t = get(sql, session);
  const c = check(t, start, length);
  if (!("ok" in c)) return c;
  if (length > 0)
    sql.exec(
      "INSERT INTO transcript_parts (session, start, length) VALUES (?, ?, ?)",
      session,
      start,
      length,
    );
  const run = length === 0 ? t.run : length < SMALL ? t.run + 1 : 0;
  sql.exec(
    `INSERT INTO transcripts (session, bytes, parts, run, final_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (session) DO UPDATE SET bytes = bytes + excluded.bytes,
       parts = parts + excluded.parts, run = excluded.run, final_at = excluded.final_at`,
    session,
    length,
    length > 0 ? 1 : 0,
    run,
    final ? now : null,
  );
  // Keep the newest MAX_BYTES: the oldest parts go.
  let keptFrom = t.keptFrom;
  let dropped = 0;
  const end = start + length;
  for (const p of sql
    .exec<PartDb>(
      "SELECT start, length, merged FROM transcript_parts WHERE session = ? ORDER BY start LIMIT ?",
      session,
      DROP_PER_APPEND,
    )
    .toArray()) {
    if (end - keptFrom <= MAX_BYTES) break;
    gone(sql, partKey(agent, session, partOf(p)), now);
    sql.exec(
      "DELETE FROM transcript_parts WHERE session = ? AND start = ?",
      session,
      p.start,
    );
    keptFrom = p.start + p.length;
    dropped++;
  }
  if (dropped > 0)
    sql.exec(
      "UPDATE transcripts SET kept_from = ?, parts = parts - ? WHERE session = ?",
      keptFrom,
      dropped,
      session,
    );
  return { ok: true, gone: dropped > 0 };
}

/** The parts a read from `from` takes: the one holding `from`, and up to PAGE_PARTS in all. */
export function page(sql: SqlStorage, session: string, from: number): Part[] {
  return sql
    .exec<PartDb>(
      `SELECT start, length, merged FROM transcript_parts WHERE session = ? AND start + length > ?
       ORDER BY start LIMIT ?`,
      session,
      from,
      PAGE_PARTS,
    )
    .toArray()
    .map(partOf);
}

/** Is there a merge to do? */
export const mergeDue = (sql: SqlStorage): boolean =>
  sql
    .exec("SELECT 1 FROM transcripts WHERE run >= ? LIMIT 1", MERGE_AT)
    .toArray().length > 0;

/**
 * The next merge: a session whose transcript ends in MERGE_AT small parts or more, and the first
 * MERGE_PARTS of that run (they fit one piece, being small).
 */
export function nextMerge(
  sql: SqlStorage,
): { session: string; parts: Part[] } | undefined {
  const t = sql
    .exec<{ session: string; run: number }>(
      "SELECT session, run FROM transcripts WHERE run >= ? LIMIT 1",
      MERGE_AT,
    )
    .toArray()[0];
  if (t === undefined) return undefined;
  const run = sql
    .exec<PartDb>(
      "SELECT start, length, merged FROM transcript_parts WHERE session = ? ORDER BY start DESC LIMIT ?",
      t.session,
      t.run,
    )
    .toArray()
    .reverse()
    .map(partOf);
  return { session: t.session, parts: run.slice(0, MERGE_PARTS) };
}

/**
 * The merge is in R2 (`merged`, the parts' bytes in order): its parts become one, and their keys
 * go. False when the transcript changed under it (its parts dropped or pruned meanwhile): the
 * merged object goes instead.
 */
export function merged(
  sql: SqlStorage,
  agent: string,
  session: string,
  parts: Part[],
  now: number,
): boolean {
  const first = parts[0];
  const last = parts.at(-1);
  if (first === undefined || last === undefined) return false;
  const length = last.start + last.length - first.start;
  const m: Part = { start: first.start, length, merged: true };
  const still = sql
    .exec<{ n: number }>(
      "SELECT count(*) AS n FROM transcript_parts WHERE session = ? AND start >= ? AND start <= ?",
      session,
      first.start,
      last.start,
    )
    .one().n;
  if (still !== parts.length) {
    gone(sql, partKey(agent, session, m), now);
    return false;
  }
  for (const p of parts) {
    gone(sql, partKey(agent, session, p), now);
    sql.exec(
      "DELETE FROM transcript_parts WHERE session = ? AND start = ?",
      session,
      p.start,
    );
  }
  sql.exec(
    "INSERT INTO transcript_parts (session, start, length, merged) VALUES (?, ?, ?, 1)",
    session,
    m.start,
    m.length,
  );
  // The merge is the run's first part: still small, it stays in the run; else the run is after it.
  sql.exec(
    "UPDATE transcripts SET parts = parts - ?, run = max(0, run - ?) WHERE session = ?",
    parts.length - 1,
    length < SMALL ? parts.length - 1 : parts.length,
    session,
  );
  return true;
}

/** A merge that can't be made (a part lost from R2): stop asking for it, until the run grows. */
export function mergeFailed(sql: SqlStorage, session: string): void {
  sql.exec("UPDATE transcripts SET run = 0 WHERE session = ?", session);
}

/**
 * Transcripts whose session the record no longer keeps: their parts' keys go on the gone list,
 * a few sessions at a time. True when there's something for the retention pass.
 */
export function prune(sql: SqlStorage, agent: string, now: number): boolean {
  const gones = sql
    .exec<{ session: string }>(
      "SELECT session FROM transcripts WHERE session NOT IN (SELECT id FROM sessions) LIMIT ?",
      PRUNE_SESSIONS,
    )
    .toArray()
    .map((r) => r.session);
  for (const s of gones) drop(sql, agent, s, now);
  return gones.length > 0;
}

/** A transcript gone: its parts' keys to the gone list, its rows deleted. */
function drop(
  sql: SqlStorage,
  agent: string,
  session: string,
  now: number,
): void {
  for (const p of sql
    .exec<PartDb>(
      "SELECT start, length, merged FROM transcript_parts WHERE session = ?",
      session,
    )
    .toArray())
    gone(sql, partKey(agent, session, partOf(p)), now);
  sql.exec("DELETE FROM transcript_parts WHERE session = ?", session);
  sql.exec("DELETE FROM transcripts WHERE session = ?", session);
}

const EXPIRES = `s.ended_at + coalesce(t.keep_days, ${TRANSCRIPT_DAYS}) * ${DAY_MS}`;

/**
 * The "transcripts-age" retention pass: transcripts kept their days past their session's end go
 * (EXPIRE_PER_PASS a pass; their parts then wait for the gone pass). When it's next due, and
 * whether any went.
 */
export function expire(
  sql: SqlStorage,
  agent: string,
  now: number,
): { next: number | undefined; dropped: boolean } {
  const due = sql
    .exec<{ session: string }>(
      `SELECT t.session FROM transcripts t JOIN sessions s ON s.id = t.session
       WHERE s.ended_at IS NOT NULL AND ${EXPIRES} <= ? LIMIT ?`,
      now,
      EXPIRE_PER_PASS,
    )
    .toArray()
    .map((r) => r.session);
  for (const s of due) drop(sql, agent, s, now);
  if (due.length === EXPIRE_PER_PASS) return { next: now, dropped: true };
  const next = sql
    .exec<{ at: number | null }>(
      `SELECT min(${EXPIRES}) AS at FROM transcripts t JOIN sessions s ON s.id = t.session
       WHERE s.ended_at IS NOT NULL`,
    )
    .one().at;
  return { next: next ?? undefined, dropped: due.length > 0 };
}

/**
 * A new session's transcript, kept `days` (null: TRANSCRIPT_DAYS), or none at all (0: the
 * program's `transcripts: off`).
 */
export function begin(
  sql: SqlStorage,
  session: string,
  days: number | null,
): void {
  sql.exec(
    "INSERT OR IGNORE INTO transcripts (session, keep_days) VALUES (?, ?)",
    session,
    days,
  );
}

/** A session's keep_days, as begin set it (null: the default, or no row). */
export function keepDays(sql: SqlStorage, session: string): number | null {
  return (
    sql
      .exec<{ d: number | null }>(
        "SELECT keep_days AS d FROM transcripts WHERE session = ?",
        session,
      )
      .toArray()[0]?.d ?? null
  );
}

/** When a session's transcript expires, if its session ended at `endedAt`. */
export function expiresAt(
  sql: SqlStorage,
  session: string,
  endedAt: number,
): number {
  const days =
    sql
      .exec<{ d: number | null }>(
        "SELECT keep_days AS d FROM transcripts WHERE session = ?",
        session,
      )
      .toArray()[0]?.d ?? TRANSCRIPT_DAYS;
  return endedAt + days * DAY_MS;
}

/** The retention pass: one batch of gone keys past their grace deleted from R2. When it's next due. */
export async function dropGone(
  sql: SqlStorage,
  packs: R2Bucket,
  now: number,
): Promise<number | undefined> {
  const keys = sql
    .exec<{
      key: string;
    }>(
      "SELECT key FROM transcript_gone WHERE after <= ? LIMIT ?",
      now,
      GONE_PER_PASS,
    )
    .toArray()
    .map((r) => r.key);
  if (keys.length > 0) {
    // R2 first: a failed delete keeps the keys, and the pass runs again.
    await packs.delete(keys);
    for (const k of keys)
      sql.exec("DELETE FROM transcript_gone WHERE key = ?", k);
  }
  if (keys.length === GONE_PER_PASS) return now;
  const next = sql
    .exec<{
      at: number | null;
    }>("SELECT min(after) AS at FROM transcript_gone")
    .one().at;
  return next ?? undefined;
}
