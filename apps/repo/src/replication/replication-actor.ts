// The replication aspect's queued work: one delivery per destination at a time, under the cursor's
// due_at mark (replication-ops.ts scheduleDelivery).
import type * as Queue from "@githost/lib/queue";
import type * as Repo from "../repo/repo.ts";
import * as ReplicationOps from "./replication-ops.ts";

/** Deliver what `dest` hasn't acked; `attempt` counts the failures before it. */
interface ReplicationDeliverMessage {
  readonly type: "replication/deliver";
  readonly dest: string;
  readonly attempt: number;
}

type ReplicationMessage = ReplicationDeliverMessage;

const replicationPolicies: Queue.Policies<ReplicationMessage> = {
  "replication/deliver": {
    kind: "must-not-be-lost",
    why: "The events wait in replication_out until acked, and nothing else delivers them if this is lost; the delete saga waits on it. The receiver never throws: a failed call queues its own successor with backoff.",
    cost: 1,
    rows: { read: 70, written: 19 },
  },
};

async function receiveReplicationMessage(
  access: Queue.ReceiveAccess<Repo.Context>,
  message: ReplicationMessage,
): Promise<void> {
  await ReplicationOps.deliverQueued(
    access.context,
    message.dest,
    message.attempt,
  );
}

export type { ReplicationMessage as Message };
export {
  replicationPolicies as policies,
  receiveReplicationMessage as receive,
};
