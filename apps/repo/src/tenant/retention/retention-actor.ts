// The Tenant's retention message: a scheduled prune, behind retention_state's mark.
import type * as Queue from "@githost/lib/queue";
import type * as Tenant from "../tenant.ts";
import * as RetentionOps from "./retention-ops.ts";

interface RetentionPruneMessage {
  readonly type: "retention/prune";
}

type RetentionMessage = RetentionPruneMessage;

const retentionPolicies: Queue.Policies<RetentionMessage> = {
  "retention/prune": {
    kind: "may-be-dropped",
    why: "Scheduled, a day apart. Its mark is cleared in its one transaction, and the next write of anything prunable queues another, so a dropped prune is only a later one.",
    cost: 0,
  },
};

async function receiveRetentionMessage(
  access: Queue.ReceiveAccess<Tenant.Context>,
  _message: RetentionMessage,
): Promise<void> {
  // One type today, the prune, which carries nothing beyond its type.
  RetentionOps.prune(access.context, Date.now());
}

export type { RetentionMessage as Message };
export { retentionPolicies as policies, receiveRetentionMessage as receive };
