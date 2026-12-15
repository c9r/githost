// The reach aspect's queued work: filling and refreshing members' logins (reach-logins-ops.ts),
// one bounded step at a time behind member_logins_state's mark.
import type * as Queue from "@githost/lib/queue";
import type * as Tenant from "../tenant.ts";
import * as ReachLoginsOps from "./reach-logins-ops.ts";

interface ReachLoginsMessage {
  readonly type: "reach/logins";
}

type ReachMessage = ReachLoginsMessage;

const reachPolicies: Queue.Policies<ReachMessage> = {
  "reach/logins": {
    kind: "must-not-be-lost",
    why: "Scheduled: a new member's login waits for it, and the daily sweep is how a rename reaches the order. The receiver never throws: a failed directory read queues its own successor a minute on, and a mark whose message was lost stops blocking after a day.",
    cost: 1,
  },
};

async function receiveReachMessage(
  access: Queue.ReceiveAccess<Tenant.Context>,
  _message: ReachMessage,
): Promise<void> {
  await ReachLoginsOps.step(access.context, Date.now());
}

export type { ReachMessage as Message };
export { reachPolicies as policies, receiveReachMessage as receive };
