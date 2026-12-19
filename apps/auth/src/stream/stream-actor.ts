// The stream aspect's queued work: delivering the Account stream when a request's own delivery
// left something (a failed call, or more than one batch). One at a time per account, under the
// cursor's dueAt mark (stream-ops.ts scheduleDelivery).
import type * as Queue from "@githost/lib/queue";
import type * as Account from "../account/account.ts";
import * as StreamOps from "./stream-ops.ts";

/** Deliver what the home Tenant hasn't acked; `attempt` counts the failures before it. */
interface StreamDeliverMessage {
  readonly type: "stream/deliver";
  readonly attempt: number;
}

type StreamMessage = StreamDeliverMessage;

const streamPolicies: Queue.Policies<StreamMessage> = {
  "stream/deliver": {
    kind: "must-not-be-lost",
    why: "The events wait in StreamEvent until acked, and nothing else delivers them if this is lost. Queued because a delivery that failed is retried later, with backoff. The receiver never throws: a failed call queues its own successor.",
    cost: 1,
    rows: { read: 30, written: 9 },
  },
};

async function receiveStreamMessage(
  access: Queue.ReceiveAccess<Account.Context>,
  message: StreamMessage,
): Promise<void> {
  // One message type so far: stream/deliver.
  await StreamOps.deliverQueued(access.context, message.attempt);
}

export type { StreamMessage as Message };
export { streamPolicies as policies, receiveStreamMessage as receive };
