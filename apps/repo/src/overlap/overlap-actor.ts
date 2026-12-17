// The overlap aspect's actor messages (queue.ts's conventions): overlap/fold, a bounded step of
// pushes folded into the path index with their feed rows, armed by a ref update through the aspect's
// mark, overlap/sweep, the stale branches' rows forgotten a page at a time, and overlap/remeasure, the
// index measured again a page of refs at a time when the default branch moves (githost#95). Each step is bounded
// (overlap-ops.ts) and queues its own next step.
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Repo from "../repo/repo.ts";
import * as OverlapOps from "./overlap-ops.ts";

/** Retry a failed step after a minute: its pending rows and the mark stay. */
const RETRY_MS = 60_000;

interface OverlapFoldMessage {
  readonly type: "overlap/fold";
}

interface OverlapSweepMessage {
  readonly type: "overlap/sweep";
}

/** The index measured again after the default branch moved (githost#95), a page of refs a step. */
interface OverlapRemeasureMessage {
  readonly type: "overlap/remeasure";
}

type OverlapMessage =
  | OverlapFoldMessage
  | OverlapSweepMessage
  | OverlapRemeasureMessage;

/** Each step keeps its throw in: the mark stays set, so the step re-queues itself. */
async function receiveOverlapMessage(
  access: Queue.ReceiveAccess<Repo.Context>,
  message: OverlapMessage,
): Promise<void> {
  const { context } = access;
  const now = Date.now();
  const self: Repo.ContextAccess = {
    context,
    claims: undefined,
    iss: undefined,
  };
  try {
    if (message.type === "overlap/fold") await OverlapOps.foldStep(self, now);
    else if (message.type === "overlap/remeasure")
      await OverlapOps.remeasureStep(self, now);
    else OverlapOps.sweep(self, now);
  } catch (error) {
    console.error(
      message.type + " failed; retrying:",
      error instanceof Error ? error.message : String(error),
    );
    QueueSql.enqueue(context.sql, message, {
      priority: Queue.PRIORITY_BACKGROUND,
      scheduled: now + RETRY_MS,
    });
  }
}

const overlapPolicies: Queue.Policies<OverlapMessage> = {
  "overlap/fold": {
    kind: "must-not-be-lost",
    why: "The fold mark stays set while a step is queued, so nothing else re-enqueues it: a lost step would leave every later push out of the index and unrecorded. Local SQL and ≤ WATCH_PAGE outbox puts (the built-in watch's) a step; one engine read for a rewrite's measure, at most one a step.",
    cost: 1,
  },
  "overlap/sweep": {
    kind: "must-not-be-lost",
    why: "The sweep's mark stays set while a step is queued, so nothing else re-enqueues it: a lost step would keep stale branches in every overlap read.",
    cost: 0,
  },
  "overlap/remeasure": {
    kind: "must-not-be-lost",
    why: "The remeasure mark stays set while a step is queued, so a lost step would stop the pass for good: branches the default branch took in would stay in every overlap read. One engine read a step (≤ 25 refs), local SQL otherwise.",
    cost: 1,
  },
};

export type { OverlapMessage as Message };
export { receiveOverlapMessage as receive, overlapPolicies as policies };
