// The link aspect's message: `link/told`, whether a computer is connected, told to its owner's Account.
//
// Only this object knows whether the computer's socket is open, and the list of an owner's runners and
// the pick of one for a start (auth's runner aspect) are the Account's, which can't ask every runner's
// queue. So it's told when that changes, on githost-session-moved as `runner/link`:
//
// - online, when the computer connects and the Account doesn't have it so already;
// - offline, when githostd says it's shutting down, or once it has been gone past the grace
//   (link-actor.ts). A laptop that drops and comes back all day tells nothing: until the grace is over
//   the list says online, while this object, which a start asks, knows better.
//
// The message says how things stand when it's sent, TELL_MS after it was queued, so a githostd that
// restarts tells nothing either.
//
// - await ports.sendLink: one queue send.
//
// Must not be lost: an owner's list would go on showing a computer that's gone as online. A send that
// fails is tried again with backoff.
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Ctx from "../runner-queue-context.ts";
import * as RunnerSql from "../runner-queue-sql.ts";
import * as LinkActor from "./link-actor.ts";
import * as LinkOps from "./link-ops.ts";

interface ToldMessage {
  readonly type: "link/told";
}

const MESSAGE: ToldMessage = { type: "link/told" };
/** How long after a socket opens or closes the Account is told. */
const TELL_MS = 2_000;
const RETRY_MS = 30_000;

/** In the caller's transaction: its owner may have to hear how the runner's connection stands. */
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
  const online = since !== undefined;
  if (RunnerSql.selectLinkTold(context.sql) === online) return;
  // Dropped, and within the grace: `link/lost` tells it if it stays away.
  if (
    !online &&
    context.entity.leftHow === "failed" &&
    now - at < LinkActor.GRACE_MS
  )
    return;
  try {
    await context.ports.sendLink({
      kind: "runner/link",
      ownerId: context.entity.ownerId,
      runner: context.entity.runnerId,
      online,
      at,
    });
  } catch (error) {
    console.error(
      "runner " +
        context.entity.runnerId +
        ": telling its owner it's " +
        (online ? "online" : "offline"),
      error,
    );
    QueueSql.ensure<ToldMessage>(context.sql, MESSAGE, {
      priority: Queue.PRIORITY_BACKGROUND,
      scheduled: now + RETRY_MS,
    });
    return;
  }
  RunnerSql.setLinkTold(context.sql, online);
  // It may have connected or gone while that was sent, when this still said what was told before.
  if (LinkOps.online(context) !== online) queueTold(context, Date.now());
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
