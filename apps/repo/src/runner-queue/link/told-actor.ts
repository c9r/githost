// The link aspect's message: `link/told`, whether a computer is connected, told to its owner's Account.
//
// Only this object knows whether the computer's socket is open, and the list of an owner's runners and
// the pick of one for a start (auth's runner aspect) are the Account's, which can't ask every runner's
// queue. So each opening and closing queues this message, and it's sent on githost-session-moved as
// `runner/link`. It says how things stand when it's sent, not when it was queued, TELL_MS on, so a
// socket that drops and is back at once is told once.
//
// - await ports.sendLink: one queue send.
//
// Must not be lost: an owner's list would go on showing a computer that's gone as online. A send that
// fails is tried again with backoff.
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Ctx from "../runner-queue-context.ts";
import * as LinkOps from "./link-ops.ts";

interface ToldMessage {
  readonly type: "link/told";
}

const MESSAGE: ToldMessage = { type: "link/told" };
/** How long after a socket opens or closes the Account is told. */
const TELL_MS = 2_000;
const RETRY_MS = 30_000;

/** In the caller's transaction: the runner's socket opened, or its last one closed, at `now`. */
function queueTold(context: Ctx.Context, now: number): void {
  QueueSql.ensure<ToldMessage>(context.sql, MESSAGE, {
    priority: Queue.PRIORITY_BACKGROUND,
    scheduled: now + TELL_MS,
  });
}

async function receiveToldMessage(
  access: Queue.ReceiveAccess<Ctx.Context>,
): Promise<void> {
  const { context } = access;
  const now = Date.now();
  const since = LinkOps.onlineSince(context, now);
  const at = since ?? context.entity.leftAt;
  if (at === null) return;
  try {
    await context.ports.sendLink({
      kind: "runner/link",
      ownerId: context.entity.ownerId,
      runner: context.entity.runnerId,
      online: since !== undefined,
      at,
    });
  } catch (error) {
    console.error(
      "runner " +
        context.entity.runnerId +
        ": telling its owner it's " +
        (since === undefined ? "offline" : "online"),
      error,
    );
    QueueSql.ensure<ToldMessage>(context.sql, MESSAGE, {
      priority: Queue.PRIORITY_BACKGROUND,
      scheduled: now + RETRY_MS,
    });
  }
}

const toldPolicies: Queue.Policies<ToldMessage> = {
  "link/told": {
    kind: "must-not-be-lost",
    why: "An owner's list would go on showing a computer that's gone as online, and starts be picked for it.",
    cost: 1,
  },
};

export type { ToldMessage as Message };
export {
  TELL_MS,
  toldPolicies as policies,
  queueTold,
  receiveToldMessage as receive,
};
