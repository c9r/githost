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
// Merging (the gateway's, on the actor queue): an append that leaves MERGE_AT small parts at a
// transcript's end marks it due, and queues the one transcript/merge message. A merge folds the
// run's first MERGE_PARTS parts into one object: their bytes read from R2 (≤ MERGE_PARTS gets), the
// merged object put (1), then, in one transaction, their rows become its row and their keys go to
// the gone list, deleted after GONE_GRACE_MS. A reader sees the same bytes at the same offsets
// before, during and after: the old objects outlive any read that found them. An append during a
// merge lands after its parts, and the swap touches only the parts it read. A large part (SMALL or
// more) is never merged: the run begins past it. One merge a message; the next is queued if any
// transcript is still due. So a transcript holds about bytes / SMALL parts however long its
// session runs (2,064 at the very most: see MAX_PARTS), and an append past MAX_PARTS is refused.
//
// How long is the goal repository's to say (`transcripts:`, `transcripts_days:` in its
// .githost/config), read once as the session starts (session-ops.ts keptDays) and kept with it
// (begin): a later change is for later sessions, and deletes nothing already kept. Off (0 days),
// every append is refused as closed, whatever the runner sends.
import type { R2UploadedPart } from "@cloudflare/workers-types";
import * as ChainSince from "@githost/lib/chain-since";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as TranscriptLeaks from "./transcript-leaks.ts";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as AgentsSql from "../agents/agents-sql.ts";
import * as Machine from "../machine/machine.ts";
import * as MachineOps from "../machine/machine-ops.ts";
import * as MachineSql from "../machine/machine-sql.ts";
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

const deleted = (): HttpError =>
  new HttpError({
    status: 410,
    type: "deleted",
    message: "This transcript was deleted for good",
  });

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

/** A new session's transcript is kept `days`: 0 none, null the default. In the start's transaction. */
function begin(
  context: Account.Context,
  session: string,
  days: number | null,
): void {
  if (days !== null)
    TranscriptSql.insertKept(
      context.sql,
      { accountId: context.entity.accountId, session },
      days,
    );
}

/** Where bytes cut from a longer text end whole: before a last character left unfinished. */
function charEnd(bytes: Uint8Array): number {
  let i = bytes.length;
  // Back over continuation bytes (10xxxxxx) to the last character's lead byte.
  let back = 0;
  while (
    back < 4 &&
    i - back - 1 >= 0 &&
    (bytes[i - back - 1]! & 0xc0) === 0x80
  )
    back++;
  const lead = i - back - 1;
  if (lead < 0) return i;
  const b = bytes[lead]!;
  const need = b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : b >= 0xc0 ? 2 : 1;
  return back + 1 >= need ? i : lead;
}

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
 * The session, when the caller may append to it: the runner that holds it (its runner claims name
 * the session's runner and owner), or the agent itself for its own session on a person's machine
 * (machinesSession). Otherwise why not.
 */
async function appendersSession(
  access: Account.ContextAccess,
  session: string,
): Promise<Session.Val | Session.TranscriptRefusal> {
  const { caller, context } = access;
  if (caller.kind === "claims" && AccountOps.isSelf(access))
    return await machinesSession(access, session);
  if (caller.kind !== "claims" || caller.opened.claims.kind !== "runner")
    return "no-session";
  const claims = caller.opened.claims;
  if (context.entity.type !== "Bot") return "no-session";
  const row = SessionSql.select(context.sql, {
    accountId: context.entity.accountId,
    id: session,
  });
  if (
    row === undefined ||
    row.runner !== claims.runner ||
    row.runnerOwnerId !== claims.owner
  )
    return "no-session";
  return row;
}

/**
 * The agent itself appends to its own session on a person's machine (githost's plugin, which has no
 * runner), only while its person says that machine's transcripts go to githost (requirements §7):
 * otherwise `not-chosen`, and the plugin keeps them on the machine. The person's own object is asked
 * at every append (1 call, and 1 to see they're still in the organization that owns the agent), so
 * turning it off, or leaving, stops the next one. A runner's session is never the agent's
 * to append to: its runner holds it.
 */
async function machinesSession(
  access: Account.ContextAccess,
  session: string,
): Promise<Session.Val | Session.TranscriptRefusal> {
  const { context } = access;
  const agent = context.entity;
  if (agent.type !== "Bot") return "no-session";
  const ref = { accountId: agent.accountId, id: session };
  const row = SessionSql.select(context.sql, ref);
  if (row === undefined || !Machine.onMachine(row.runner)) return "no-session";
  const on = MachineSql.selectSessionMachine(
    context.sql,
    ref.accountId,
    session,
  );
  if (on === undefined) return "not-chosen";
  const answer = await MachineOps.askPerson(
    access,
    agent,
    on.askedId ?? agent.ownerId,
    { id: on.machineId, name: on.name },
  );
  if (answer !== "githost") return "not-chosen";
  // After the await: the session as it stands now.
  return SessionSql.select(context.sql, ref) ?? "no-session";
}

/** May a part go now: the check, and a runner's closed a day after its session ended. */
function checkAt(
  session: Session.Val,
  t: Transcript.Val,
  start: number,
  length: number,
  now: number,
): Session.TranscriptCheck {
  const c = Transcript.check(t, start, length);
  if (!("ok" in c)) return c;
  // A session on a person's machine stays open until its plugin sends the last piece: what waits
  // there for the person's answer goes up whenever they say yes (requirements §7).
  if (
    session.endedAt !== null &&
    !Machine.onMachine(session.runner) &&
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

/**
 * PUT /transcripts/:session: where would a part of `length` bytes at `start` stand? No subrequests
 * for a runner, at most 2 for a session on a person's machine (its person's answer);
 * a transcript at MAX_PARTS has its merge run armed (queued) on the way.
 */
async function checkTranscript(
  access: Account.ContextAccess,
  session: string,
  body: Session.TranscriptCheckBody,
  now: number,
): Promise<Session.TranscriptCheck> {
  const row = await appendersSession(access, session);
  if (typeof row === "string") return { refused: row };
  const t = transcriptOf(access.context, session);
  armIfFull(access.context, t);
  return checkAt(row, t, body.start, body.length, now);
}

/**
 * When the first line of a transcript that has a time was written, as Claude Code stamps each. Older
 * than its session, the conversation was copied from an earlier one, which no id says.
 */
function firstTimeIn(bytes: ArrayBuffer): number | undefined {
  const text = new TextDecoder().decode(bytes);
  const at = Date.parse(
    /"timestamp":\s*"(\d{4}-\d\d-\d\dT[^"]{1,20})"/.exec(text)?.[1] ?? "",
  );
  return Number.isNaN(at) ? undefined : at;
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
  const row = await appendersSession(access, session);
  if (typeof row === "string") return { refused: row };
  const length = bytes.byteLength;
  const before = transcriptOf(context, session);
  armIfFull(context, before);
  const first = checkAt(row, before, start, length, now);
  if (!("ok" in first)) return first;
  const ref = { accountId: context.entity.accountId, session };
  const objectKey = Transcript.partKey(ref, start, crypto.randomUUID());
  // githost's own credentials in it are redacted before it's stored (transcript-leaks.ts).
  const scanned =
    length > 0
      ? await TranscriptLeaks.scanAppend(
          access,
          ref,
          start,
          new Uint8Array(bytes),
          now,
        )
      : null;
  if (scanned !== null)
    await context.env.transcripts.put(objectKey, scanned.stored, {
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
    const oldest = start === 0 ? firstTimeIn(bytes) : undefined;
    if (oldest !== undefined)
      SessionSql.beganBy(
        context.sql,
        { accountId: ref.accountId, id: session },
        oldest,
      );
    if (scanned !== null)
      TranscriptSql.upsertTail(context.sql, ref, start + length, scanned.tail);
    const t = transcriptOf(context, session);
    if (length > 0) noteRun(context, t);
    return { bytes: t.bytes, final: t.finalAt !== null };
  });
}

/**
 * Who may read its transcripts: the agent itself, its person owner, or its chain (still a member,
 * 1), and no one else: not a site administrator, not a deputy or an organization's owner outside the
 * chain, and never because a repository is public (requirements.md, "Every mechanism"). Anyone else
 * is answered as if there were no such session, the same 404. Only a full credential reads one (a
 * session, or a full-access token): a fine-grained token names repositories and permissions, and
 * none of them is an agent's transcript. Whoever came to be above it since it was made (they adopted
 * it, or were handed it) reads the sessions started from then on, and one from before as if there were
 * none. One that goes on with a conversation from before counts as from before: its transcript may
 * hold what was said then, or a summary of it.
 * The one exception is the person asked about this session's computer (its SessionMachine row's
 * askedId), with a full credential: they read this session only, whatever the adoption (it came off
 * their own computer), and for an organization's agent while they're still a member of it (1).
 */
async function requireReader(
  access: Account.ContextAccess,
  session: string,
): Promise<void> {
  const { context } = access;
  const { accountId, type } = context.entity;
  const principal = AccountOps.principalOf(access);
  if (type !== "Bot" || principal?.token !== null) throw noSession();
  const own = AccountOps.isSelf(access) || AccountOps.isPersonOwner(access);
  const from = SessionSql.selectFrom(context.sql, { accountId, id: session });
  if (
    !own &&
    principal.kind === "user" &&
    MachineSql.selectSessionMachine(context.sql, accountId, session)
      ?.askedId === principal.id
  ) {
    // Not its owner (settled above), so its owner is an organization: are they still in it?
    const { member } = await AccountOps.orgStandingOf(
      access,
      context.entity.ownerId,
      principal.id,
    );
    if (!member || from === undefined) throw noSession();
    return;
  }
  const chain = AgentsSql.selectTree(context.sql, accountId)?.chain ?? [];
  if (!own && !(await AccountOps.isChainMember(access, chain)))
    throw noSession();
  if (from === undefined) throw noSession();
  if (own) return;
  const since = AgentsSql.selectSince(context.sql, accountId);
  if (from < ChainSince.sinceOf(since, principal.id)) throw noSession();
}

/**
 * DELETE /transcripts/:session: deleted for good, by a person signed in with a full credential who
 * reads it: the agent's person owner, the person asked about this session's computer, or a person of
 * the agent's chain whose standing covers the session (as requireReader), either of those while a
 * member of the organization that owns it (1). Its reads are 410 from now, what comes later is
 * refused `deleted`, and its bytes (parts and whole) go from R2 at the next retention pass, a grace
 * after. Anyone else: 404, as for a session they can't see.
 */
async function deleteTranscript(
  access: Account.ContextAccess,
  session: string,
  now: number,
): Promise<void> {
  const { context } = access;
  const agent = context.entity;
  const principal = AccountOps.principalOf(access);
  if (
    agent.type !== "Bot" ||
    principal === undefined ||
    principal.kind !== "user" ||
    principal.token !== null
  )
    throw noSession();
  const ref = { accountId: agent.accountId, session };
  const from = SessionSql.selectFrom(context.sql, {
    accountId: ref.accountId,
    id: session,
  });
  if (from === undefined) throw noSession();
  if (!AccountOps.isPersonOwner(access)) {
    const asked =
      MachineSql.selectSessionMachine(context.sql, ref.accountId, session)
        ?.askedId === principal.id;
    const chain = AgentsSql.selectTree(context.sql, ref.accountId)?.chain ?? [];
    if (!asked && !chain.includes(principal.id)) throw noSession();
    // A chain person deletes only what they read: a session from before they came above it isn't theirs.
    if (
      !asked &&
      from <
        ChainSince.sinceOf(
          AgentsSql.selectSince(context.sql, ref.accountId),
          principal.id,
        )
    )
      throw noSession();
    const { member } = await AccountOps.orgStandingOf(
      access,
      agent.ownerId,
      principal.id,
    );
    if (!member) throw noSession();
  }
  context.storage.transactionSync(() => {
    TranscriptSql.markDeleted(
      context.sql,
      ref,
      principal.id,
      now,
      now + Transcript.GONE_GRACE_MS,
    );
    scheduleAfterChange(context);
  });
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
  await requireReader(access, session);
  const { context } = access;
  const ref = { accountId: context.entity.accountId, session };
  const t = transcriptOf(context, session);
  if (t.deletedAt !== null) throw deleted();
  const from = Math.max(offsetOf(params, "from", 0), t.keptFrom);
  const final = t.finalAt !== null;
  const part = TranscriptSql.selectPartAt(context.sql, ref, from);
  if (part === undefined) return { from, text: "", next: null, final };
  const at = Math.max(from, part.start);
  // At most `limit` bytes (default and most: PAGE_BYTES), never the whole of a large part.
  const limit = Math.min(
    offsetOf(params, "limit", Transcript.PAGE_BYTES),
    Transcript.PAGE_BYTES,
  );
  const partEnd = part.start + part.length;
  const asked = Math.min(partEnd, at + Math.max(1, limit));
  const object = await context.env.transcripts.get(part.objectKey, {
    range: { offset: at - part.start, length: asked - at },
  });
  // Gone from R2 under a read (its grace passed): skipped, as if dropped, and said.
  if (object === null)
    console.error(
      "transcript/read: " +
        part.objectKey +
        " is missing from R2; bytes " +
        String(at) +
        " to " +
        String(asked) +
        " are skipped",
    );
  const bytes =
    object === null
      ? new Uint8Array()
      : new Uint8Array(await object.arrayBuffer());
  // A cut inside the part ends before a character, never inside one.
  const kept = asked < partEnd ? charEnd(bytes) : bytes.length;
  const end = object === null ? asked : at + kept;
  const text = new TextDecoder().decode(bytes.subarray(0, kept));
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
    for (const { session, kept } of TranscriptSql.selectDue(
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
        kept,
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

// ---- Merging

/** Queue the one transcript/merge message, unless its mark says it's queued. */
function scheduleMerge(context: Account.Context): void {
  const { sql } = context;
  if (TranscriptSql.markMerge(sql, context.entity.accountId, Date.now()))
    QueueSql.enqueue(
      sql,
      { type: "transcript/merge" },
      { priority: Queue.PRIORITY_BACKGROUND },
    );
}

/**
 * After an append: a run of MERGE_AT small parts at the transcript's end makes it due, and queues
 * the merge. Call it in the append's transaction.
 */
function noteRun(context: Account.Context, t: Transcript.Val): void {
  const run = TranscriptSql.selectRun(
    context.sql,
    t,
    t.runFrom,
    Transcript.MERGE_AT,
  );
  if (run.length < Transcript.MERGE_AT) return;
  TranscriptSql.setMergeDue(context.sql, t, true);
  scheduleMerge(context);
}

/**
 * A transcript at MAX_PARTS takes no part until merging frees some: its merge is queued again (if
 * its message was dropped, no append would), so the refusal is for a while, not for good.
 */
function armIfFull(context: Account.Context, t: Transcript.Val): void {
  if (t.parts < Transcript.MAX_PARTS) return;
  context.storage.transactionSync(() => {
    noteRun(context, t);
  });
}

/**
 * The bytes of a merge's parts, in order, from R2 (one get each), or the first part missing there
 * (or short).
 */
async function readParts(
  context: Account.Context,
  parts: readonly Transcript.Part[],
): Promise<
  { readonly bytes: Uint8Array } | { readonly missing: Transcript.Part }
> {
  const bodies = await Promise.all(
    parts.map(async (p) => {
      const object = await context.env.transcripts.get(p.objectKey);
      return object === null ? null : await object.arrayBuffer();
    }),
  );
  const length = parts.reduce((n, p) => n + p.length, 0);
  const whole = new Uint8Array(length);
  let at = 0;
  for (const [i, p] of parts.entries()) {
    const body = bodies[i];
    if (body === null || body === undefined || body.byteLength < p.length)
      return { missing: p };
    whole.set(new Uint8Array(body, 0, p.length), at);
    at += p.length;
  }
  return { bytes: whole };
}

/**
 * The plan for the next merge, or undefined when there's none. A due transcript's run (from
 * runFrom) of MERGE_AT parts or more: its first small parts, MERGE_PARTS at most and up to a large
 * part, are merged when there are two or more, and the run then begins past that large part. Fewer
 * than two before a large part: the run begins past it now, and the next is looked at (MERGE_AT
 * at most, each a read of MERGE_AT rows; past that it stays due, for the next message). A run under
 * MERGE_AT is due no longer. Call it in a transaction.
 */
function planMerge(context: Account.Context): Transcript.MergePlan | undefined {
  const { sql } = context;
  const accountId = context.entity.accountId;
  const session = TranscriptSql.selectMergeDue(sql, accountId);
  if (session === undefined) return undefined;
  const ref = { accountId, session };
  for (let step = 0; step < Transcript.MERGE_AT; step++) {
    const t = TranscriptSql.select(sql, ref);
    const run =
      t === undefined
        ? []
        : TranscriptSql.selectRun(sql, ref, t.runFrom, Transcript.MERGE_AT);
    if (run.length < Transcript.MERGE_AT) {
      TranscriptSql.setMergeDue(sql, ref, false);
      return undefined;
    }
    const cut = run.findIndex((p) => p.length >= Transcript.SMALL);
    const parts = run.slice(
      0,
      cut === -1
        ? Transcript.MERGE_PARTS
        : Math.min(cut, Transcript.MERGE_PARTS),
    );
    const large =
      cut !== -1 && cut <= Transcript.MERGE_PARTS ? run[cut] : undefined;
    const settle = large === undefined ? null : large.start + large.length;
    const first = parts[0];
    const last = parts.at(-1);
    if (parts.length < 2 || first === undefined || last === undefined) {
      // Nothing to merge before a large part: what's before it is settled.
      if (settle === null) {
        TranscriptSql.setMergeDue(sql, ref, false);
        return undefined;
      }
      TranscriptSql.settleRun(sql, ref, settle);
      continue;
    }
    return {
      ref,
      parts,
      merged: {
        start: first.start,
        length: last.start + last.length - first.start,
        objectKey: Transcript.partKey(ref, first.start, crypto.randomUUID()),
      },
      settle,
    };
  }
  // Still due (MERGE_AT large parts settled this time): the next message goes on from here.
  return undefined;
}

/**
 * The transcript/merge message: one merge, MERGE_COST R2 calls at most. Its mark clears first. The
 * merged key goes on the gone list before its put, so a merge that dies before its swap leaves
 * nothing behind; the swap takes it off. A part missing from R2 settles the run past it (logged).
 * Then the next merge is queued if any transcript is still due.
 */
async function mergeParts(context: Account.Context): Promise<void> {
  const { sql } = context;
  const accountId = context.entity.accountId;
  const plan = context.storage.transactionSync(() => {
    TranscriptSql.clearMerge(sql, accountId);
    const next = planMerge(context);
    if (next === undefined) {
      if (TranscriptSql.selectMergeDue(sql, accountId) !== undefined)
        scheduleMerge(context);
      return undefined;
    }
    TranscriptSql.markGone(
      sql,
      accountId,
      next.merged.objectKey,
      Date.now() + Transcript.GONE_GRACE_MS,
    );
    scheduleAfterChange(context);
    return next;
  });
  if (plan === undefined) return;
  const read = await readParts(context, plan.parts);
  if ("bytes" in read)
    await context.env.transcripts.put(plan.merged.objectKey, read.bytes, {
      httpMetadata: { contentType: "application/x-ndjson" },
    });
  else
    console.error(
      "transcript/merge: " +
        read.missing.objectKey +
        " is missing from R2; the run is settled past it",
    );
  context.storage.transactionSync(() => {
    if ("bytes" in read)
      TranscriptSql.swapMerged(
        sql,
        plan,
        Date.now() + Transcript.GONE_GRACE_MS,
      );
    else
      TranscriptSql.settleRun(
        sql,
        plan.ref,
        read.missing.start + read.missing.length,
      );
    scheduleAfterChange(context);
    if (TranscriptSql.selectMergeDue(sql, accountId) !== undefined)
      scheduleMerge(context);
  });
}

// ---- The whole transcript (program#390)

/** Queue the one transcript/whole message, unless its mark says it's queued. */
function scheduleWhole(context: Account.Context): void {
  if (
    TranscriptSql.markWhole(context.sql, context.entity.accountId, Date.now())
  )
    QueueSql.enqueue(
      context.sql,
      { type: "transcript/whole" },
      { priority: Queue.PRIORITY_BACKGROUND },
    );
}

/**
 * GET /transcripts/:session/whole: where the session's whole transcript stands. Ready when its
 * assembly reached where the transcript ends now, or, for a session still writing, within
 * WHOLE_FRESH_MS of being assembled (so a reader of a live one isn't chased by its appends). A
 * stale or failed one is assembled again, from where the transcript is kept to its end now; one
 * being assembled says how far it is. No subrequest past the reader's check.
 */
async function askWhole(
  access: Account.ContextAccess,
  session: string,
  now: number,
): Promise<Transcript.WholeState> {
  const { context } = access;
  const ref = { accountId: context.entity.accountId, session };
  await requireReader(access, session);
  return context.storage.transactionSync((): Transcript.WholeState => {
    const t = transcriptOf(context, session);
    if (t.deletedAt !== null) throw deleted();
    const final = t.finalAt !== null;
    if (t.bytes === t.keptFrom)
      return {
        ready: true,
        objectKey: null,
        from: t.keptFrom,
        to: t.bytes,
        final,
      };
    const w = TranscriptSql.selectWhole(context.sql, ref);
    if (w !== undefined && w.failed === null && w.keptFrom === t.keptFrom) {
      if (
        w.readyAt !== null &&
        (w.upTo === t.bytes ||
          (!final && now - w.readyAt < Transcript.WHOLE_FRESH_MS))
      )
        return {
          ready: true,
          objectKey: w.objectKey,
          from: w.keptFrom,
          to: w.upTo,
          final: final && w.upTo === t.bytes,
        };
      if (w.readyAt === null)
        return {
          ready: false,
          done: w.done,
          of: w.upTo - w.keptFrom,
          failed: null,
        };
    }
    TranscriptSql.startWhole(
      context.sql,
      {
        ...ref,
        keptFrom: t.keptFrom,
        upTo: t.bytes,
        objectKey: Transcript.wholeKey(ref, crypto.randomUUID()),
        askedAt: now,
      },
      now + Transcript.GONE_GRACE_MS,
    );
    scheduleAfterChange(context);
    scheduleWhole(context);
    return {
      ready: false,
      done: 0,
      of: t.bytes - t.keptFrom,
      failed: w?.failed ?? null,
    };
  });
}

/**
 * The bytes `from` to `to` of a transcript, from the parts holding them (one ranged R2 get each,
 * WHOLE_GETS at most), or why not: more parts than that (the run waits for its merge), or a part
 * gone from R2 or short.
 */
async function readWindow(
  context: Account.Context,
  ref: Transcript.Ref,
  from: number,
  to: number,
): Promise<
  | { readonly bytes: Uint8Array }
  | { readonly wait: true }
  | { readonly missing: string }
> {
  const parts = TranscriptSql.selectPartsIn(
    context.sql,
    ref,
    from,
    to,
    Transcript.WHOLE_GETS + 1,
  );
  if (parts.length > Transcript.WHOLE_GETS) return { wait: true };
  const bodies = await Promise.all(
    parts.map(async (p) => {
      const at = Math.max(from, p.start);
      const end = Math.min(to, p.start + p.length);
      const object = await context.env.transcripts.get(p.objectKey, {
        range: { offset: at - p.start, length: end - at },
      });
      return {
        at,
        end,
        body:
          object === null ? null : new Uint8Array(await object.arrayBuffer()),
      };
    }),
  );
  const bytes = new Uint8Array(to - from);
  let expect = from;
  for (const [i, b] of bodies.entries()) {
    const key = parts[i]?.objectKey ?? "";
    if (
      b.at !== expect ||
      b.body === null ||
      b.body.byteLength !== b.end - b.at
    )
      return { missing: key };
    bytes.set(b.body, b.at - from);
    expect = b.end;
  }
  if (expect !== to) return { missing: "the bytes up to " + String(to) };
  return { bytes };
}

/**
 * The transcript/whole message: one step of one assembly, WHOLE_COST R2 calls at most. Its mark
 * clears first. The window after what's done is read from the parts; a whole of one window is one
 * put, a longer one an R2 multipart upload, created at its first step, a part a step, completed at
 * its last. A part gone from R2 fails it (asking again starts over); a window over more parts than
 * a step reads waits for the merge. Then the next step is queued while any assembly is due.
 */
async function stepWholes(
  context: Account.Context,
  now: number,
): Promise<void> {
  const { sql } = context;
  const accountId = context.entity.accountId;
  const w = context.storage.transactionSync(() => {
    TranscriptSql.clearWholeMark(sql, accountId);
    return TranscriptSql.selectWholeDue(sql, accountId);
  });
  if (w === undefined) return;
  const ref = { accountId, session: w.session };
  const from = w.keptFrom + w.done;
  const to = Math.min(w.upTo, from + Transcript.WHOLE_PART);
  const read = await readWindow(context, ref, from, to);
  if ("wait" in read) {
    context.storage.transactionSync(() => {
      scheduleMerge(context);
      scheduleWhole(context);
    });
    return;
  }
  if ("missing" in read) {
    console.error(
      "transcript/whole: " +
        read.missing +
        " is missing from R2; " +
        w.objectKey +
        " fails",
    );
    context.storage.transactionSync(() => {
      TranscriptSql.failWhole(sql, w, "a part of it is gone from storage");
      if (TranscriptSql.selectWholeDue(sql, accountId) !== undefined)
        scheduleWhole(context);
    });
    return;
  }
  const last = to === w.upTo;
  const bucket = context.env.transcripts;
  let uploadId = w.uploadId;
  let etags = w.etags;
  if (w.done === 0 && last)
    await bucket.put(w.objectKey, read.bytes, {
      httpMetadata: { contentType: "application/x-ndjson" },
    });
  else {
    const upload =
      uploadId === null
        ? await bucket.createMultipartUpload(w.objectKey, {
            httpMetadata: { contentType: "application/x-ndjson" },
          })
        : bucket.resumeMultipartUpload(w.objectKey, uploadId);
    uploadId = upload.uploadId;
    const put: unknown = JSON.parse(etags);
    const parts: R2UploadedPart[] = Array.isArray(put)
      ? put.filter(isUploaded)
      : [];
    const part = await upload.uploadPart(parts.length + 1, read.bytes);
    parts.push({ partNumber: part.partNumber, etag: part.etag });
    if (last) await upload.complete(parts);
    etags = JSON.stringify(parts);
  }
  context.storage.transactionSync(() => {
    const kept = TranscriptSql.stepWhole(sql, w, {
      done: to - w.keptFrom,
      uploadId,
      etags,
      readyAt: last ? now : null,
    });
    // Asked again meanwhile (a new key): what this step put is let go.
    if (!kept)
      TranscriptSql.markGone(
        sql,
        accountId,
        w.objectKey,
        now + Transcript.GONE_GRACE_MS,
      );
    scheduleAfterChange(context);
    if (TranscriptSql.selectWholeDue(sql, accountId) !== undefined)
      scheduleWhole(context);
  });
}

/** A part as an earlier step kept it. */
function isUploaded(v: unknown): v is R2UploadedPart {
  return (
    typeof v === "object" &&
    v !== null &&
    typeof Reflect.get(v, "partNumber") === "number" &&
    typeof Reflect.get(v, "etag") === "string"
  );
}

export {
  appendTranscript,
  deleteTranscript,
  askWhole,
  stepWholes,
  begin,
  checkTranscript,
  mergeParts,
  parseCheckBody,
  readTranscript,
  retain,
  scheduleAfterChange,
  transcriptOf,
};
