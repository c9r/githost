// The decisions aspect's actor messages: decisions/sweep, the retention sweep of kept versions
// (queue.ts's conventions, as pulls/sweep). A kept version arms it through the aspect's mark, so a
// burst of acts enqueues one message; each run removes one bounded page and schedules the next.
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Repo from "../repo/repo.ts";
import * as DecisionsOps from "./decisions-ops.ts";

/** Retry a failed sweep after an hour: nothing is lost meanwhile, versions only wait longer. */
const SWEEP_RETRY_MS = 3_600_000;

interface DecisionsSweepMessage {
  readonly type: "decisions/sweep";
}

type DecisionsMessage = DecisionsSweepMessage;

/** decisions/sweep: one step. It never lets a throw out: the mark stays set, so it retries itself. */
function receiveDecisionsMessage(
  access: Queue.ReceiveAccess<Repo.Context>,
  message: DecisionsMessage,
): Promise<void> {
  const { context } = access;
  const now = Date.now();
  try {
    DecisionsOps.sweep({ context, claims: undefined, iss: undefined }, now);
  } catch (error) {
    console.error(
      "decisions/sweep failed; retrying in an hour:",
      error instanceof Error ? error.message : String(error),
    );
    QueueSql.enqueue(context.sql, message, {
      priority: Queue.PRIORITY_BACKGROUND,
      scheduled: now + SWEEP_RETRY_MS,
    });
  }
  return Promise.resolve();
}

const decisionsPolicies: Queue.Policies<DecisionsMessage> = {
  "decisions/sweep": {
    kind: "must-not-be-lost",
    why: "The sweep's mark stays set while a step is queued, so nothing else re-enqueues it: a lost step would keep every later version past the window, counted against the payer.",
    cost: 0,
  },
};

export type { DecisionsMessage as Message };
export { receiveDecisionsMessage as receive, decisionsPolicies as policies };
