// The outbox aspect's message: `outbox/send`, which takes up to 100 unsent moves in seq order and
// sends them in one sendBatch to githost-session-moved (design/runner-queue.md, "Queue"), as many
// of them as fit a batch's bytes (SEND_BATCH_BYTES); the rest go in the next send.
//
// Must not be lost: a move never told leaves the agent's Account showing the wrong state. So the
// receiver never lets a throw out. It clears the mark first, so a move written during its await
// queues the next send. A failed send leaves the rows, records the failure, and queues its
// successor at backoff. Rows go only after the send resolves, so a death between the two sends them
// again, and Account drops the stale ones by seq. At most two are pending: the running one and the
// one its mark allows.
//
// Interleaving
// - await sendMoves: requests run meanwhile and may add moves and queue the next send. After it,
//   only the rows read before the await are deleted (through their last seq).
import type * as Inbound from "@githost/lib/inbound";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Ctx from "../runner-queue-context.ts";
import * as OutboxSql from "./outbox-sql.ts";

interface OutboxSendMessage {
  readonly type: "outbox/send";
}

type OutboxMessage = OutboxSendMessage;

/** Moves per send: one sendBatch takes at most 100 messages. */
const SEND_BATCH = 100;
/**
 * Bytes of one sendBatch, and of one message: under Queues' 256 KB a batch and 128 KB a message,
 * with room. A move's `kept` is capped in characters (runner-queue-parse.ts keptOf), so a few moves
 * ending with kept work, or one in a script of two bytes a character, outgrew them: the send failed,
 * and every retry took the same first rows, so no later move on the runner reached auth.
 */
const SEND_BATCH_BYTES = 200 * 1024;
const MESSAGE_BYTES = 100 * 1024;

/** A message's size, as its JSON's UTF-8 bytes: no less than the queue's own serialization of it. */
function bytesOf(message: Inbound.SessionMovedMessage): number {
  return new TextEncoder().encode(JSON.stringify(message)).byteLength;
}

/**
 * The move as it fits one message: whole, else without its kept work's notes, else with as much of
 * its kept work as fits. The state is what auth must hear; the kept work is what it shows beside it.
 */
function fitted(
  message: Inbound.SessionMovedMessage,
): Inbound.SessionMovedMessage {
  if (bytesOf(message) <= MESSAGE_BYTES || message.kept === null)
    return message;
  let kept = message.kept.map((k) => ({ ...k, notes: [] }));
  let out = { ...message, kept };
  while (bytesOf(out) > MESSAGE_BYTES && kept.length > 0) {
    kept = kept.slice(0, Math.floor(kept.length / 2));
    out = { ...message, kept };
  }
  console.warn(
    `runner ${message.runner}: session ${message.session}'s move cut to ${String(kept.length)} of ${String(message.kept.length)} kept, without notes, to fit a message`,
  );
  return out;
}

/** The send's own backoff: doubling from 2 s, up to 10 minutes. */
const FIRST_MS = 2_000;
const MAX_MS = 600_000;

/** Queue a send unless one is queued already (the mark), in the caller's transaction. */
function queueSend(context: Ctx.Context, now: number, delayMs = 0): void {
  if (OutboxSql.markSend(context.sql))
    QueueSql.enqueue<OutboxMessage>(
      context.sql,
      { type: "outbox/send" },
      { priority: Queue.PRIORITY_FOREGROUND, scheduled: now + delayMs },
    );
}

/** Note a move for the agent's Account, and queue the send. */
function tell(
  context: Ctx.Context,
  move: Omit<OutboxSql.Move, "seq">,
  now: number,
): void {
  OutboxSql.insertMove(context.sql, move);
  queueSend(context, now);
}

async function receiveSend(context: Ctx.Context): Promise<void> {
  OutboxSql.clearSend(context.sql);
  const moves = OutboxSql.selectUnsent(context.sql, SEND_BATCH);
  const last = moves.at(-1);
  if (last === undefined) return;
  const runner = context.entity.runnerId;
  // auth's own type: one it doesn't accept is dropped there, and the session never moves.
  const all: Inbound.SessionMovedMessage[] = moves.map((m) => ({
    kind: "session/moved",
    agentId: m.agentId,
    session: m.session,
    runner,
    seq: m.seq,
    state: m.state,
    why: m.why,
    nativeId: m.nativeId,
    workdir: m.workdir,
    until: m.until,
    remoteControlUrl: m.remoteControlUrl,
    ran: m.ran,
    ...(m.incident === null ? {} : { incident: m.incident }),
    ...(m.cut === null || m.cut === undefined ? {} : { cut: m.cut }),
    kept:
      m.kept?.map((k) => ({
        repo: k.repo,
        repository: k.repository ?? null,
        ref: k.ref ?? null,
        sha: k.sha ?? null,
        result: k.result ?? null,
        notes: k.notes ?? [],
      })) ?? null,
  }));
  // As many as fit a batch, at least one: the rest are the next send's.
  const messages: Inbound.SessionMovedMessage[] = [];
  let bytes = 0;
  for (const m of all.map(fitted)) {
    const size = bytesOf(m);
    if (messages.length > 0 && bytes + size > SEND_BATCH_BYTES) break;
    messages.push(m);
    bytes += size;
  }
  const through = messages.at(-1)?.seq ?? last.seq;
  try {
    await context.ports.sendMoves(messages);
  } catch (error) {
    const failures = OutboxSql.recordFailure(
      context.sql,
      error instanceof Error ? error.message : String(error),
    );
    console.error(
      "runner " + runner + ": sending moves failed (" + String(failures) + ")",
      error,
    );
    queueSend(
      context,
      Date.now(),
      Math.min(MAX_MS, FIRST_MS * 2 ** (failures - 1)),
    );
    return;
  }
  OutboxSql.deleteThrough(context.sql, through);
  OutboxSql.recordSuccess(context.sql);
  if (OutboxSql.selectUnsent(context.sql, 1).length > 0)
    queueSend(context, Date.now());
}

/** The aspect's one message: `outbox/send`. */
async function receiveOutboxMessage(
  access: Queue.ReceiveAccess<Ctx.Context>,
  _message: OutboxMessage,
): Promise<void> {
  await receiveSend(access.context);
}

const outboxPolicies: Queue.Policies<OutboxMessage> = {
  "outbox/send": {
    kind: "must-not-be-lost",
    why: "A move never told leaves the agent's Account showing the wrong state. Queued so sends run one at a time, in seq order, off the request path.",
    cost: 1,
    rows: { read: 30, written: 9 },
  },
};

export type { OutboxMessage as Message };
export {
  outboxPolicies as policies,
  queueSend,
  receiveOutboxMessage as receive,
  tell,
};
