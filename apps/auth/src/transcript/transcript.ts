// The transcript aspect's types and limits. A session's transcript is what its harness writes,
// newline-delimited JSON, appended by its runner at offsets: each append an R2 object, the Account
// keeping where each starts. The wire types (PUT's check, POST's append, GET's page) are the session
// aspect's (session.ts), which its client already speaks.
import type * as Session from "../session/session.ts";

/** One append at most: the runner sends 4 MiB pieces. */
const MAX_PIECE = 4 << 20;
/** The most one read returns, whatever `limit` asks: a part can be MAX_PIECE or more (merged). */
const PAGE_BYTES = 1 << 20;
/** The bytes kept of a transcript: past this, its oldest parts go. */
const MAX_BYTES = 512 << 20;
/**
 * Parts at most: a guard. Merging keeps a transcript far below it however long its session runs: at
 * most one large part (SMALL or more) per SMALL bytes kept, one small part a large one cut off
 * before each, and a run under MERGE_AT, so 2 × MAX_BYTES / SMALL + MERGE_AT (2,064) at the very
 * most, and about bytes / SMALL for a session of small appends. An append past it, while merging
 * catches up, is refused (too-big) before its bytes are put: never taken and lost.
 */
const MAX_PARTS = 20_000;
/**
 * A part under this is small, worth merging; one at or over it is left as it is. So a transcript
 * holds at most MAX_BYTES / SMALL (1,024) parts that aren't small.
 */
const SMALL = 512 << 10;
/** A run of this many small parts at a transcript's end makes it due for a merge. */
const MERGE_AT = 16;
/**
 * Small parts one merge folds into one object, the first of the run: MERGE_PARTS R2 gets and one put
 * (MERGE_COST), and the object stays under MERGE_PARTS × SMALL = MAX_PIECE, so a read of it is no
 * bigger than an append's. A merge that's still small stays first in the run and is folded again.
 */
const MERGE_PARTS = 8;
/** The R2 calls of one merge: its parts' gets and the merged object's put. */
const MERGE_COST = MERGE_PARTS + 1;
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

/**
 * One window of a whole transcript's assembly (program#390): every part of its multipart upload but
 * the last is this long, as R2 requires one size for them, and at least its 5 MiB minimum.
 */
const WHOLE_PART = 5 << 20;
/**
 * Parts one window can overlap, at most: settled parts are SMALL or more, but for the one small part
 * a large one cut off before each (2 × WHOLE_PART / SMALL + 1), and the run after them is under
 * MERGE_AT while it isn't due. A window that would need more waits for the merge.
 */
const WHOLE_GETS = 2 * Math.ceil(WHOLE_PART / SMALL) + 1 + MERGE_AT;
/** One assembly step's R2 calls: its range gets, the upload's create, the part's put, and complete. */
const WHOLE_COST = WHOLE_GETS + 3;
/** How long a whole transcript's download link opens it, from when it's made. */
const WHOLE_LINK_MS = 10 * 60_000;
/** A live session's whole transcript is served this long after it's assembled, though it has grown. */
const WHOLE_FRESH_MS = 5 * 60_000;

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
  /** The byte from which every part is small: the run a merge folds. */
  readonly runFrom: number;
};

/** One append's part: where it starts, how long, and its R2 object. */
type TranscriptPart = {
  readonly start: number;
  readonly length: number;
  readonly objectKey: string;
};

/**
 * One merge: the small parts at the start of a transcript's run (MERGE_PARTS at most, up to a large
 * part), the object they become, and where the run begins after it when a large part cut it off
 * (past that part; null otherwise).
 */
type TranscriptMergePlan = {
  readonly ref: TranscriptRef;
  readonly parts: readonly TranscriptPart[];
  readonly merged: TranscriptPart;
  readonly settle: number | null;
};

/** The retention pass's mark. */
type TranscriptRetention = {
  readonly accountId: number;
  readonly dueAt: number;
  readonly generation: number;
};

/** A whole transcript's assembly, as kept. */
type TranscriptWhole = TranscriptRef & {
  readonly keptFrom: number;
  readonly upTo: number;
  readonly objectKey: string;
  readonly uploadId: string | null;
  readonly done: number;
  readonly etags: string;
  readonly askedAt: number;
  readonly readyAt: number | null;
  readonly failed: string | null;
  readonly linkHash: string | null;
  readonly linkUntil: number | null;
};

/** Where a whole transcript stands for its reader (the session aspect's wire type). */
type TranscriptWholeState = Session.TranscriptWholeState;

/** A whole transcript's R2 key: beside its parts, with a nonce of its own. */
function wholeKey(ref: TranscriptRef, nonce: string): string {
  return (
    "transcripts/" +
    String(ref.accountId) +
    "/" +
    ref.session +
    "/whole-" +
    nonce
  );
}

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
    runFrom: 0,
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
  TranscriptMergePlan as MergePlan,
  TranscriptRetention as Retention,
  TranscriptWhole as Whole,
  TranscriptWholeState as WholeState,
};
export {
  check,
  wholeKey,
  WHOLE_COST,
  WHOLE_FRESH_MS,
  WHOLE_LINK_MS,
  WHOLE_GETS,
  WHOLE_PART,
  emptyOf,
  partKey,
  DAY_MS,
  DROP_PER_APPEND,
  EXPIRE_PER_PASS,
  GONE_GRACE_MS,
  GONE_PER_PASS,
  MAX_BYTES,
  MAX_PARTS,
  MERGE_AT,
  MERGE_COST,
  MERGE_PARTS,
  MOVE_PER_PASS,
  MAX_PIECE,
  OPEN_AFTER_END_MS,
  PAGE_BYTES,
  SMALL,
  TRANSCRIPT_DAYS,
};
