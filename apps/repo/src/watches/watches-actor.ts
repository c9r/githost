// The watches aspect's actor messages (queue.ts's conventions): watches/ring, a page of ringing
// armed by a ref update through the aspect's mark, and watches/sweep, the retention sweep of kept
// versions. Each step is bounded (watches-ops.ts) and queues its own next step.
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Repo from "../repo/repo.ts";
import type * as Watches from "./watches.ts";
import * as WatchesOnceOps from "./watches-once-ops.ts";
import * as WatchesOps from "./watches-ops.ts";

/** Retry a failed sweep after an hour: nothing is lost meanwhile, versions only wait longer. */
const SWEEP_RETRY_MS = 3_600_000;
/** Retry a failed ring step after a minute: its pending row and the mark stay. */
const RING_RETRY_MS = 60_000;

interface WatchesRingMessage {
  readonly type: "watches/ring";
}

interface WatchesSweepMessage {
  readonly type: "watches/sweep";
}

/** A thing that watches wait on moved: tell them, if it's done (watches-once-ops.ts). */
interface WatchesDoneMessage {
  readonly type: "watches/done";
  readonly thing: Watches.Thing;
}

/** Watches that waited their whole time. */
interface WatchesExpireMessage {
  readonly type: "watches/expire";
}

type WatchesMessage =
  | WatchesRingMessage
  | WatchesSweepMessage
  | WatchesDoneMessage
  | WatchesExpireMessage;

/** Each step keeps its throw in: the mark stays set, so the step re-queues itself. */
async function receiveWatchesMessage(
  access: Queue.ReceiveAccess<Repo.Context>,
  message: WatchesMessage,
): Promise<void> {
  const { context } = access;
  const now = Date.now();
  const self: Repo.ContextAccess = {
    context,
    claims: undefined,
    iss: undefined,
  };
  const retry =
    message.type === "watches/ring" || message.type === "watches/done"
      ? RING_RETRY_MS
      : SWEEP_RETRY_MS;
  try {
    switch (message.type) {
      case "watches/ring":
        await WatchesOps.ringStep(self, now);
        break;
      case "watches/sweep":
        WatchesOps.sweep(self, now);
        break;
      case "watches/done":
        WatchesOnceOps.doneStep(self, message.thing, now);
        break;
      case "watches/expire":
        WatchesOnceOps.expireStep(self, now);
        break;
      default:
        return Queue.unknownMessage(message);
    }
  } catch (error) {
    if (error instanceof Queue.UnknownQueueMessage) throw error;
    console.error(
      message.type + " failed; retrying:",
      error instanceof Error ? error.message : String(error),
    );
    QueueSql.enqueue(context.sql, message, {
      priority: Queue.PRIORITY_BACKGROUND,
      scheduled: now + retry,
    });
  }
}

const watchesPolicies: Queue.Policies<WatchesMessage> = {
  "watches/ring": {
    kind: "must-not-be-lost",
    why: "The ring mark stays set while a step is queued, so nothing else re-enqueues it: a lost step would leave every later push's watchers unrung. Paged (≤ RING_PAGE outbox puts a step); one engine read only for an update whose paths its writer didn't know.",
    cost: 1,
  },
  "watches/sweep": {
    kind: "must-not-be-lost",
    why: "The sweep's mark stays set while a step is queued, so nothing else re-enqueues it: a lost step would keep every later version past the window, counted against the payer.",
    cost: 0,
  },
  "watches/done": {
    kind: "must-not-be-lost",
    why: "A thing is done once: a lost step would leave whoever waits on it asleep until their watch expires. Paged (≤ TELL_PAGE watches a step), local SQL.",
    cost: 0,
  },
  "watches/expire": {
    kind: "must-not-be-lost",
    why: "The expiry's mark stays set while a step is queued, so nothing else re-enqueues it: a lost step would leave watches waiting for good, with nothing told.",
    cost: 0,
  },
};

export type { WatchesMessage as Message };
export { receiveWatchesMessage as receive, watchesPolicies as policies };
