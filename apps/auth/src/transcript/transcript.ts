// The transcript aspect's types and limits. A session's transcript is what its harness writes,
// newline-delimited JSON, appended by its runner at offsets: each append an R2 object, the Account
// keeping where each starts. The wire types (PUT's check, POST's append, GET's page) are the session
// aspect's (session.ts), which its client already speaks.
import type * as Session from "../session/session.ts";

/** One append at most: the runner sends 4 MiB pieces. */
const MAX_PIECE = 4 << 20;
/** The bytes kept of a transcript: past this, its oldest parts go. */
const MAX_BYTES = 512 << 20;
/**
 * Parts at most. The gateway merged small parts on the server to stay far below this; the port
 * doesn't yet, so a transcript appended every 30 s is full after about a week (too-big).
 */
const MAX_PARTS = 20_000;
/** A transcript stays open this long after its session ends, for the runner's last appends. */
const OPEN_AFTER_END_MS = 24 * 3600_000;
/** Days a transcript is kept after its session ends, unless it says otherwise. */
const TRANSCRIPT_DAYS = 90;
const DAY_MS = 24 * 3600_000;
/** Transcripts one retention pass lets go of, their days past. */
const EXPIRE_PER_PASS = 10;
/** Keys one retention pass deletes from R2: one batched delete takes ≤ 1,000. */
const GONE_PER_PASS = 1000;
/**
 * Part keys one retention pass moves to the gone list from transcripts let go, so its transaction
 * stays small (a transcript may hold MAX_PARTS); what's left is the next pass's, due at once.
 */
const MOVE_PER_PASS = 1000;
/** A gone part's key outlives it this long, for reads that found it. */
const GONE_GRACE_MS = 5 * 60_000;
/** Parts dropped from the front at most per append, to keep MAX_BYTES. */
const DROP_PER_APPEND = 64;

/** Row shapes are types, not interfaces, so DO SQL can read them. A transcript's address: its agent and its session. */
type TranscriptRef = {
  readonly accountId: number;
  readonly session: string;
};

/** A transcript as kept; a session with none has bytes 0. */
type TranscriptVal = TranscriptRef & {
  readonly bytes: number;
  readonly keptFrom: number;
  readonly parts: number;
  readonly finalAt: number | null;
  readonly keepDays: number | null;
};

/** One append's part: where it starts, how long, and its R2 object. */
type TranscriptPart = {
  readonly start: number;
  readonly length: number;
  readonly objectKey: string;
};

/** The retention pass's mark. */
type TranscriptRetention = {
  readonly accountId: number;
  readonly dueAt: number;
  readonly generation: number;
};

/** A part's R2 key: the agent, the session, where it starts, and a nonce of its own. */
function partKey(ref: TranscriptRef, start: number, nonce: string): string {
  return (
    "transcripts/" +
    String(ref.accountId) +
    "/" +
    ref.session +
    "/" +
    String(start).padStart(16, "0") +
    "-" +
    nonce
  );
}

/** A session with no transcript yet. */
function emptyOf(ref: TranscriptRef): TranscriptVal {
  return {
    ...ref,
    bytes: 0,
    keptFrom: 0,
    parts: 0,
    finalAt: null,
    keepDays: null,
  };
}

/** May `length` bytes go at `start`? `have` when start isn't where it ends. */
function check(
  t: TranscriptVal,
  start: number,
  length: number,
): Session.TranscriptCheck {
  if (t.finalAt !== null || t.keepDays === 0) return { refused: "closed" };
  if (start !== t.bytes) return { have: t.bytes };
  if (length > MAX_PIECE || (length > 0 && t.parts >= MAX_PARTS))
    return { refused: "too-big" };
  return { ok: true };
}

export type {
  TranscriptRef as Ref,
  TranscriptVal as Val,
  TranscriptPart as Part,
  TranscriptRetention as Retention,
};
export {
  check,
  emptyOf,
  partKey,
  DAY_MS,
  DROP_PER_APPEND,
  EXPIRE_PER_PASS,
  GONE_GRACE_MS,
  GONE_PER_PASS,
  MAX_BYTES,
  MAX_PARTS,
  MOVE_PER_PASS,
  MAX_PIECE,
  OPEN_AFTER_END_MS,
  TRANSCRIPT_DAYS,
};
