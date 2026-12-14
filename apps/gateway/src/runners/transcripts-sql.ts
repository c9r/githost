// A session's transcript (program projects/runner/issues/transcripts.md): the runner appends it
// by offset, so a retry repeats nothing, and closes it at the end. The bytes are R2 objects, one
// per append, keyed by the agent, the session and where the part starts; the Account DO keeps
// the parts, so a read is one call here and a page of R2 gets. Parts of a session the record has
// pruned (sessions-sql.ts, KEEP_SESSIONS) are deleted from R2 by a retention pass, a batch at a
// time.
import transcripts0001 from "../../migrations/transcripts/0001-transcripts.sql";

export const migrations = [
  {
    aspect: "transcripts",
    version: 1,
    name: "transcripts",
    sql: transcripts0001,
  },
];

/** One append at most: the runner sends 4 MiB pieces. */
export const MAX_PIECE = 4 << 20;
/** A transcript at most, in bytes and in parts (an append every 30 s is 2,880 a day). */
export const MAX_BYTES = 512 << 20;
export const MAX_PARTS = 20_000;
/** A transcript stays open this long after its session ends, for the runner's last appends. */
export const OPEN_AFTER_END_MS = 24 * 3600_000;
/** Parts one read returns at most: a page, and where to read on. */
export const PAGE_PARTS = 8;
/** Keys one retention pass deletes from R2 (one batched delete takes ≤ 1,000). */
export const GONE_PER_PASS = 1000;
/** Pruned sessions one start moves to the gone list. */
const PRUNE_SESSIONS = 10;

/** The R2 key of a session's part starting at `start`. */
export const partKey = (agent: string, session: string, start: number) =>
  `transcripts/${agent.toLowerCase()}/${session}/${String(start).padStart(16, "0")}`;

export interface Transcript {
  readonly bytes: number;
  readonly parts: number;
  readonly finalAt: number | null;
}

export function get(sql: SqlStorage, session: string): Transcript {
  const r = sql
    .exec<{ bytes: number; parts: number; final_at: number | null }>(
      "SELECT bytes, parts, final_at FROM transcripts WHERE session = ?",
      session,
    )
    .toArray()[0];
  return r === undefined
    ? { bytes: 0, parts: 0, finalAt: null }
    : { bytes: r.bytes, parts: r.parts, finalAt: r.final_at };
}

export type Refusal = "closed" | "too-big";

/** May `length` bytes go at `start`? `have` when start isn't where the transcript ends. */
export function check(
  t: Transcript,
  start: number,
  length: number,
): { ok: true } | { have: number } | { refused: Refusal } {
  if (t.finalAt !== null) return { refused: "closed" };
  if (start !== t.bytes) return { have: t.bytes };
  if (t.bytes + length > MAX_BYTES || (length > 0 && t.parts >= MAX_PARTS))
    return { refused: "too-big" };
  return { ok: true };
}

/** Record an append whose bytes are in R2 (none for an empty closing append). */
export function append(
  sql: SqlStorage,
  session: string,
  start: number,
  length: number,
  final: boolean,
  now: number,
): { ok: true } | { have: number } | { refused: Refusal } {
  const c = check(get(sql, session), start, length);
  if (!("ok" in c)) return c;
  if (length > 0)
    sql.exec(
      "INSERT INTO transcript_parts (session, start, length) VALUES (?, ?, ?)",
      session,
      start,
      length,
    );
  sql.exec(
    `INSERT INTO transcripts (session, bytes, parts, final_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (session) DO UPDATE SET bytes = bytes + excluded.bytes,
       parts = parts + excluded.parts, final_at = excluded.final_at`,
    session,
    length,
    length > 0 ? 1 : 0,
    final ? now : null,
  );
  return { ok: true };
}

/** The parts a read from `from` takes: the one holding `from`, and up to PAGE_PARTS in all. */
export function page(
  sql: SqlStorage,
  session: string,
  from: number,
): { start: number; length: number }[] {
  return sql
    .exec<{ start: number; length: number }>(
      `SELECT start, length FROM transcript_parts WHERE session = ? AND start + length > ?
       ORDER BY start LIMIT ?`,
      session,
      from,
      PAGE_PARTS,
    )
    .toArray();
}

/**
 * Transcripts whose session the record no longer keeps: their parts' keys go on the gone list,
 * a few sessions at a time. True when there's something for the retention pass.
 */
export function prune(sql: SqlStorage, agent: string): boolean {
  const gone = sql
    .exec<{ session: string }>(
      "SELECT session FROM transcripts WHERE session NOT IN (SELECT id FROM sessions) LIMIT ?",
      PRUNE_SESSIONS,
    )
    .toArray()
    .map((r) => r.session);
  for (const s of gone) {
    for (const p of sql
      .exec<{ start: number }>(
        "SELECT start FROM transcript_parts WHERE session = ?",
        s,
      )
      .toArray())
      sql.exec(
        "INSERT OR IGNORE INTO transcript_gone (key) VALUES (?)",
        partKey(agent, s, p.start),
      );
    sql.exec("DELETE FROM transcript_parts WHERE session = ?", s);
    sql.exec("DELETE FROM transcripts WHERE session = ?", s);
  }
  return gone.length > 0;
}

/** The retention pass: one batch of gone keys deleted from R2. When it's next due. */
export async function dropGone(
  sql: SqlStorage,
  packs: R2Bucket,
  now: number,
): Promise<number | null> {
  const keys = sql
    .exec<{ key: string }>(
      "SELECT key FROM transcript_gone LIMIT ?",
      GONE_PER_PASS,
    )
    .toArray()
    .map((r) => r.key);
  if (keys.length === 0) return null;
  // R2 first: a failed delete keeps the keys, and the pass runs again.
  await packs.delete(keys);
  for (const k of keys)
    sql.exec("DELETE FROM transcript_gone WHERE key = ?", k);
  return keys.length === GONE_PER_PASS ? now : null;
}
