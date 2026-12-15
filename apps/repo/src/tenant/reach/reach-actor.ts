// The reach aspect's queued work: filling and refreshing members' logins (reach-logins-ops.ts),
// one bounded step at a time behind member_logins_state's mark; and telling auth a member left, so
// the credentials they made for the organization's agents end (rev-authority A2b).
import type { MemberLeftMessage } from "@githost/lib/inbound";
import type * as Queue from "@githost/lib/queue";
import type * as Tenant from "../tenant.ts";
import * as ReachLoginsOps from "./reach-logins-ops.ts";

interface ReachLoginsMessage {
  readonly type: "reach/logins";
}

/** A member left at `at`: auth hears it on `githost-member-left`. Queued with the removal. */
interface ReachMemberLeftMessage {
  readonly type: "reach/member-left";
  readonly memberId: number;
  readonly at: number;
}

type ReachMessage = ReachLoginsMessage | ReachMemberLeftMessage;

const reachPolicies: Queue.Policies<ReachMessage> = {
  "reach/logins": {
    kind: "must-not-be-lost",
    why: "Scheduled: a new member's login waits for it, and the daily sweep is how a rename reaches the order. The receiver never throws: a failed directory read queues its own successor a minute on, and a mark whose message was lost stops blocking after a day.",
    cost: 1,
  },
  "reach/member-left": {
    kind: "must-not-be-lost",
    why: "Queued in the removal's transaction: the only way auth hears that the tokens this member made for the organization's agents must end. A failed send throws, and the drain tries it again.",
    cost: 1,
  },
};

async function receiveReachMessage(
  access: Queue.ReceiveAccess<Tenant.Context>,
  message: ReachMessage,
): Promise<void> {
  switch (message.type) {
    case "reach/logins":
      await ReachLoginsOps.step(access.context, Date.now());
      return;
    case "reach/member-left": {
      const { context } = access;
      const sent: MemberLeftMessage = {
        kind: "member-left",
        orgId: context.entity.tenantId,
        memberId: message.memberId,
        at: message.at,
      };
      await context.env.MemberLeftQueue.send(sent);
      return;
    }
  }
}

export type { ReachMessage as Message };
export { reachPolicies as policies, receiveReachMessage as receive };
