// The repository's retention message: its daily step, behind repo_retention's mark.
import type * as Queue from "@githost/lib/queue";
import type * as Repo from "../repo/repo.ts";
import * as RetentionOps from "./retention-ops.ts";

interface RetentionStepMessage {
  readonly type: "retention/step";
}

type RetentionMessage = RetentionStepMessage;

const retentionPolicies: Queue.Policies<RetentionMessage> = {
  "retention/step": {
    kind: "may-be-dropped",
    why: "Scheduled, a day apart. Its mark is cleared in its first transaction, and the next event queues another, or does once the mark is a day overdue, so a dropped step is only a later one. Run twice, it has one successor waiting.",
    // The directory's read of who to warn.
    cost: 1,
  },
};

/** One type, the step, which carries nothing beyond its type. */
function receiveRetentionMessage(
  access: Queue.ReceiveAccess<Repo.Context>,
  _message: RetentionMessage,
): Promise<void> {
  return RetentionOps.step(access.context, Date.now());
}

export type { RetentionMessage as Message };
export { retentionPolicies as policies, receiveRetentionMessage as receive };
