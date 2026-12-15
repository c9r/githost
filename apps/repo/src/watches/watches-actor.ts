// The watches aspect's actor messages (queue.ts's conventions): watches/ring, a page of ringing
// armed by a ref update through the aspect's mark, and watches/sweep, the retention sweep of kept
// versions. Each step is bounded (watches-ops.ts) and queues its own next step.
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Repo from "../repo/repo.ts";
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

type WatchesMessage = WatchesRingMessage | WatchesSweepMessage;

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
    message.type === "watches/ring" ? RING_RETRY_MS : SWEEP_RETRY_MS;
  try {
    if (message.type === "watches/ring") await WatchesOps.ringStep(self, now);
    else WatchesOps.sweep(self, now);
  } catch (error) {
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
};

export type { WatchesMessage as Message };
export { receiveWatchesMessage as receive, watchesPolicies as policies };
