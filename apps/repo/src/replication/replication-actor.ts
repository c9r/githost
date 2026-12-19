// The replication aspect's queued work: the fan-out, one per repository while it waits (the queue
// coalesces it), and a destination behind's retry, one per destination object.
import type * as Queue from "@githost/lib/queue";
import type * as Repo from "../repo/repo.ts";
import * as ReplicationOps from "./replication-ops.ts";

type ReplicationMessage =
  | ReplicationOps.FanoutMessage
  | ReplicationOps.RetryMessage;

const replicationPolicies: Queue.Policies<ReplicationMessage> = {
  "replication/fanout": {
    kind: "must-not-be-lost",
    why: "The log waits past the fan-out's cursor until it runs, and nothing else sends it: lost, the Tenant and every Inbox miss what happened until the next write, and the delete saga waits on it. It never throws: a destination that fails is held behind and retried on its own.",
    cost: 24,
    // At most FANOUT_ROWS + 1 log rows, the cursor, the repository and up to FANOUT_DESTS destinations
    // behind; written, what each row sent and the cursor. Holding items for a destination behind
    // writes more, and the round doesn't reach it.
    rows: { read: 60, written: 40 },
  },
  "replication/retry": {
    kind: "must-not-be-lost",
    why: "A destination behind holds its items in stream_held until this sends them, and nothing else does; the delete saga waits on it. The receiver never throws: a failed call queues itself again with backoff.",
    cost: 1,
    rows: { read: 70, written: 19 },
  },
};

async function receiveReplicationMessage(
  access: Queue.ReceiveAccess<Repo.Context>,
  message: ReplicationMessage,
): Promise<void> {
  switch (message.type) {
    case "replication/fanout":
      return ReplicationOps.fanoutQueued(access.context);
    case "replication/retry":
      return ReplicationOps.retryQueued(access.context, message.dest);
  }
}

export type { ReplicationMessage as Message };
export {
  replicationPolicies as policies,
  receiveReplicationMessage as receive,
};
