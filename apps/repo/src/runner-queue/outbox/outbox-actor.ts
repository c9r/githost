// The outbox aspect's message: `outbox/send`, which takes up to 100 unsent moves in seq order and
// sends them in one sendBatch to githost-session-moved (design/runner-queue.md, "Queue").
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
  const messages: Inbound.SessionMovedMessage[] = moves.map((m) => ({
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
  OutboxSql.deleteThrough(context.sql, last.seq);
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
  },
};

export type { OutboxMessage as Message };
export {
  outboxPolicies as policies,
  queueSend,
  receiveOutboxMessage as receive,
  tell,
};
