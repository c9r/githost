// The jobs aspect's message: `jobs/unanswered`, the bound on a stop or retire nobody answers.
//
// A stop's session is `stopping` until its runner answers, and while it is the agent can't start
// again: this queue's live session refuses the start (409 "busy"). Something on the runner's side
// can keep it from ever answering: a container that can't come up (its saved home over its disk,
// keys-lead's, 2026-12-16), or a githostd that took the stop and died. So each stop or retire queues
// this message for BOUND_MS later, and a job still not done then fails, as the runner's own answer
// would: a stop's session ends "stopped, not confirmed: …", a retire's "retired; its folder was kept:
// …". A stop asked again past the bound settles the same way at once (JobsOps.enqueue), which is how
// a stop queued before this message existed, or auth's own hour (endOverdue), ends it.
//
// Must not be lost: nothing else ends a stop nobody answers. The receiver makes no subrequest.
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Ctx from "../runner-queue-context.ts";
import * as JobsOps from "./jobs-ops.ts";
import * as JobsSql from "./jobs-sql.ts";

interface UnansweredMessage {
  readonly type: "jobs/unanswered";
  readonly job: string;
}

/** In the caller's transaction: a stop or retire was queued. */
function queueBound(context: Ctx.Context, job: string, now: number): void {
  QueueSql.enqueue<UnansweredMessage>(
    context.sql,
    { type: "jobs/unanswered", job },
    {
      priority: Queue.PRIORITY_BACKGROUND,
      scheduled: now + JobsOps.STOP_BOUND_MS,
    },
  );
}

function receiveUnansweredMessage(
  access: Queue.ReceiveAccess<Ctx.Context>,
  message: UnansweredMessage,
): Promise<void> {
  const { context } = access;
  const now = Date.now();
  context.storage.transactionSync(() => {
    const job = JobsSql.selectJob(context.sql, message.job);
    if (job !== undefined) JobsOps.settleOverdue(context, job, now);
  });
  return Promise.resolve();
}

const unansweredPolicies: Queue.Policies<UnansweredMessage> = {
  "jobs/unanswered": {
    kind: "must-not-be-lost",
    why: "A stop nobody answers leaves its session `stopping`, and the agent can't start again: nothing else ends it.",
    cost: 0,
  },
};

export type { UnansweredMessage as Message };
export {
  unansweredPolicies as policies,
  queueBound,
  receiveUnansweredMessage as receive,
};
