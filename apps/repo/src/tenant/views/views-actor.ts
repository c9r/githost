// The views aspect's queued work: one delivery per home at a time, under the cursor's due_at mark
// (views-ops.ts scheduleDelivery).
import type * as Queue from "@githost/lib/queue";
import type * as Tenant from "../tenant.ts";
import * as ViewsOps from "./views-ops.ts";

/** Deliver what `home` hasn't acked; `attempt` counts the failures before it. */
interface ViewsDeliverMessage {
  readonly type: "views/deliver";
  readonly home: number;
  readonly attempt: number;
}

type ViewsMessage = ViewsDeliverMessage;

const viewsPolicies: Queue.Policies<ViewsMessage> = {
  "views/deliver": {
    kind: "must-not-be-lost",
    why: "The items wait in views_out until acked, and nothing else delivers them if this is lost: a home would keep reading an org its account left. The receiver never throws: a failed call queues its own successor with backoff.",
    cost: 1,
  },
};

async function receiveViewsMessage(
  access: Queue.ReceiveAccess<Tenant.Context>,
  message: ViewsMessage,
): Promise<void> {
  await ViewsOps.deliverQueued(access.context, message.home, message.attempt);
}

export type { ViewsMessage as Message };
export { viewsPolicies as policies, receiveViewsMessage as receive };
