// The transcript aspect's ops (ported from the gateway's Account transcriptCheck, transcriptAppend
// and transcriptPage, and src/runners/runner-api.ts's append). At an agent's own object.
//
// The session's runner appends by offset, so a retry repeats nothing: PUT asks where a part would
// start (no calls), POST puts its bytes in R2 under a key of their own (1) and records them, checked
// again after the put, since another append may have landed meanwhile; a loser's object goes to the
// gone list. A reader gets a page: the part holding `from`, read from R2 from there (1).
//
// Retention: a transcript goes when its session's record is let go (past KEEP_SESSIONS) or its days
// pass after its session ends; its parts' keys, and those of parts dropped past MAX_BYTES, are
// deleted from R2 after GONE_GRACE_MS by the transcript/retention message (one batched delete).
//
// Not ported: merging small parts (the gateway's alarm folded them, ≤ 9 R2 calls a merge), so a
// transcript holds one object per append, MAX_PARTS at most; and a goal repository's `transcripts:`
// config (its keepDays): every transcript is kept TRANSCRIPT_DAYS.
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as AgentsSql from "../agents/agents-sql.ts";
import type * as Session from "../session/session.ts";
import * as SessionSql from "../session/session-sql.ts";
import * as Transcript from "./transcript.ts";
import * as TranscriptSql from "./transcript-sql.ts";

const noSession = (): HttpError =>
  new HttpError({
    status: 404,
    type: "no-session",
    message: "No such session",
  });

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

/** A byte offset from the query: a whole number, `fallback` when absent. */
function offsetOf(
  params: URLSearchParams,
  name: string,
  fallback: number | null,
): number {
  const text = params.get(name);
  if (text === null) {
    if (fallback === null) throw invalid(name + ": a byte offset");
    return fallback;
  }
  if (!/^\d{1,15}$/.test(text)) throw invalid(name + ": a byte offset");
  return Number(text);
}

/** PUT's body. */
function parseCheckBody(body: unknown): Session.TranscriptCheckBody {
  if (typeof body !== "object" || body === null)
    throw invalid("Expected an object");
  const start: unknown = Reflect.get(body, "start");
  const length: unknown = Reflect.get(body, "length");
  if (
    typeof start !== "number" ||
    !Number.isSafeInteger(start) ||
    start < 0 ||
    typeof length !== "number" ||
    !Number.isSafeInteger(length) ||
    length < 0
  )
    throw invalid("start, length: byte counts");
  return { start, length };
}

/**
 * The session, when the caller is the runner that holds it (its runner claims name the session's
 * runner and owner); undefined otherwise, which says no-session.
 */
function runnersSession(
  access: Account.ContextAccess,
  session: string,
): Session.Val | undefined {
  const { caller, context } = access;
  if (caller.kind !== "claims" || caller.opened.claims.kind !== "runner")
    return undefined;
  const claims = caller.opened.claims;
  if (context.entity.type !== "Bot") return undefined;
  const row = SessionSql.select(context.sql, {
    accountId: context.entity.accountId,
    id: session,
  });
  if (
    row === undefined ||
    row.runner !== claims.runner ||
    row.runnerOwnerId !== claims.owner
  )
    return undefined;
  return row;
}

/** May a part go now: the check, and closed a day after the session ended. */
function checkAt(
  session: Session.Val,
  t: Transcript.Val,
  start: number,
  length: number,
  now: number,
): Session.TranscriptCheck {
  const c = Transcript.check(t, start, length);
  if (!("ok" in c)) return c;
  if (
    session.endedAt !== null &&
    now - session.endedAt > Transcript.OPEN_AFTER_END_MS
  )
    return { refused: "closed" };
  return c;
}

function transcriptOf(
  context: Account.Context,
  session: string,
): Transcript.Val {
  const ref = { accountId: context.entity.accountId, session };
  return TranscriptSql.select(context.sql, ref) ?? Transcript.emptyOf(ref);
}

/** PUT /transcripts/:session: where would a part of `length` bytes at `start` stand? No calls. */
function checkTranscript(
  access: Account.ContextAccess,
  session: string,
  body: Session.TranscriptCheckBody,
  now: number,
): Session.TranscriptCheck {
  const row = runnersSession(access, session);
  if (row === undefined) return { refused: "no-session" };
  return checkAt(
    row,
    transcriptOf(access.context, session),
    body.start,
    body.length,
    now,
  );
}

/**
 * POST /transcripts/:session?start=&final=: append a part (its bytes the body; none for a bare
 * close). Checked, put in R2 (1), then recorded under the check again.
 */
async function appendTranscript(
  access: Account.ContextAccess,
  session: string,
  params: URLSearchParams,
  bytes: ArrayBuffer,
  now: number,
): Promise<Session.TranscriptAppended> {
  const start = offsetOf(params, "start", null);
  const final = params.get("final") === "true";
  const { context } = access;
  const row = runnersSession(access, session);
  if (row === undefined) return { refused: "no-session" };
  const length = bytes.byteLength;
  const first = checkAt(
    row,
    transcriptOf(context, session),
    start,
    length,
    now,
  );
  if (!("ok" in first)) return first;
  const ref = { accountId: context.entity.accountId, session };
  const objectKey = Transcript.partKey(ref, start, crypto.randomUUID());
  if (length > 0)
    await context.env.transcripts.put(objectKey, bytes, {
      httpMetadata: { contentType: "application/x-ndjson" },
    });
  // After the put: what the record holds now decides.
  return context.storage.transactionSync(() => {
    const again = checkAt(
      row,
      transcriptOf(context, session),
      start,
      length,
      Date.now(),
    );
    if (!("ok" in again)) {
      if (length > 0)
        TranscriptSql.markGone(
          context.sql,
          ref.accountId,
          objectKey,
          now + Transcript.GONE_GRACE_MS,
        );
      scheduleAfterChange(context);
      return again;
    }
    const dropped = TranscriptSql.appendPart(
      context.sql,
      ref,
      { start, length, objectKey },
      final,
      now,
    );
    if (dropped > 0) scheduleAfterChange(context);
    const t = transcriptOf(context, session);
    return { bytes: t.bytes, final: t.finalAt !== null };
  });
}

/** Who may read its transcripts: the agent itself, its person owner, or its chain. 404 otherwise. */
function requireReader(access: Account.ContextAccess): void {
  const { context } = access;
  if (context.entity.type !== "Bot") throw noSession();
  if (AccountOps.isSelf(access) || AccountOps.isPersonOwner(access)) return;
  const principal = AccountOps.principalOf(access);
  const chain =
    AgentsSql.selectTree(context.sql, context.entity.accountId)?.chain ?? [];
  if (principal !== undefined && chain.includes(principal.id)) return;
  throw noSession();
}

/**
 * GET /transcripts/:session?from=: a page, the part holding `from` read from there (1). Before
 * what's still kept, from the first kept byte; at the end, empty.
 */
async function readTranscript(
  access: Account.ContextAccess,
  session: string,
  params: URLSearchParams,
): Promise<Session.TranscriptPage> {
  requireReader(access);
  const { context } = access;
  const ref = { accountId: context.entity.accountId, session };
  if (
    SessionSql.select(context.sql, {
      accountId: ref.accountId,
      id: session,
    }) === undefined
  )
    throw noSession();
  const t = transcriptOf(context, session);
  const from = Math.max(offsetOf(params, "from", 0), t.keptFrom);
  const final = t.finalAt !== null;
  const part = TranscriptSql.selectPartAt(context.sql, ref, from);
  if (part === undefined) return { from, text: "", next: null, final };
  const at = Math.max(from, part.start);
  const end = part.start + part.length;
  const object = await context.env.transcripts.get(part.objectKey, {
    range: { offset: at - part.start, length: end - at },
  });
  // Gone from R2 under a read (its grace passed): skipped, as if dropped.
  const text = object === null ? "" : await object.text();
  return { from: at, text, next: end < t.bytes ? end : null, final };
}

// ---- Retention

/**
 * Have the retention pass run when it's next due (not before `notBefore`), unless it's already due
 * as soon: a sooner time takes a new generation, so the message queued for the later one finds
 * itself stale. Call it in the transaction of the change.
 */
function scheduleAfterChange(context: Account.Context, notBefore = 0): void {
  const { sql } = context;
  const accountId = context.entity.accountId;
  const due = [
    TranscriptSql.nextGone(sql, accountId),
    TranscriptSql.nextExpiry(sql, accountId),
  ].filter((t): t is number => t !== null);
  if (due.length === 0) return;
  const dueAt = Math.max(Math.min(...due), notBefore);
  const mark = TranscriptSql.selectRetention(sql, accountId);
  if (mark !== undefined && mark.dueAt <= dueAt) return;
  const generation = (mark?.generation ?? 0) + 1;
  TranscriptSql.upsertRetention(sql, { accountId, dueAt, generation });
  QueueSql.enqueue(
    sql,
    { type: "transcript/retention", generation },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: dueAt },
  );
}

/**
 * The transcript/retention message: stale (not the mark's generation) does nothing. Otherwise the
 * mark is cleared first; transcripts due go, MOVE_PER_PASS of their parts' keys to the gone list at
 * most (a transcript with more is still due, so the next pass is due at once), and one batch of
 * keys past their grace is deleted from R2 (1), then off the list; then the next pass is scheduled.
 */
async function retain(
  context: Account.Context,
  generation: number,
  now: number,
): Promise<void> {
  const { sql } = context;
  const accountId = context.entity.accountId;
  const keys = context.storage.transactionSync(() => {
    const mark = TranscriptSql.selectRetention(sql, accountId);
    if (mark?.generation !== generation) return undefined;
    TranscriptSql.deleteRetention(sql, accountId);
    let movable = Transcript.MOVE_PER_PASS;
    for (const session of TranscriptSql.selectDue(
      sql,
      accountId,
      now,
      Transcript.EXPIRE_PER_PASS,
    )) {
      if (movable <= 0) break;
      movable -= TranscriptSql.dropTranscript(
        sql,
        { accountId, session },
        now + Transcript.GONE_GRACE_MS,
        movable,
      );
    }
    return TranscriptSql.selectGoneDue(
      sql,
      accountId,
      now,
      Transcript.GONE_PER_PASS,
    );
  });
  if (keys === undefined) return;
  // R2 first: a failed delete keeps the keys, for a pass a grace later.
  try {
    if (keys.length > 0) await context.env.transcripts.delete(keys);
  } catch (error) {
    console.error("transcript/retention: deleting from R2", error);
    context.storage.transactionSync(() => {
      scheduleAfterChange(context, Date.now() + Transcript.GONE_GRACE_MS);
    });
    return;
  }
  context.storage.transactionSync(() => {
    TranscriptSql.deleteGone(sql, accountId, keys);
    scheduleAfterChange(context);
  });
}

export {
  appendTranscript,
  checkTranscript,
  parseCheckBody,
  readTranscript,
  retain,
  scheduleAfterChange,
};
