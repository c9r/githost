// The agents aspect's queued work: a member who left an organization, whose tokens for its agents
// end a page at a time (agents-left-ops.ts), under MemberLeft's cursor.
import type * as Queue from "@githost/lib/queue";
import type * as Account from "../account/account.ts";
import * as AgentsLeftOps from "./agents-left-ops.ts";

/** One step of a member's leaving: a page of the organization's agents. */
interface AgentsMemberLeftMessage {
  readonly type: "agents/member-left";
  readonly memberId: number;
}

type AgentsMessage = AgentsMemberLeftMessage;

const agentsPolicies: Queue.Policies<AgentsMessage> = {
  "agents/member-left": {
    kind: "must-not-be-lost",
    why: "Queued with the leaving's row: nothing else ends the tokens a departed member made for the organization's agents. MemberLeft keeps the cursor; the receiver never throws, and queues its own successor while agents are left.",
    cost: AgentsLeftOps.MEMBER_LEFT_COST,
  },
};

async function receiveAgentsMessage(
  access: Queue.ReceiveAccess<Account.Context>,
  message: AgentsMessage,
): Promise<void> {
  await AgentsLeftOps.step(access.context, message.memberId);
}

export type { AgentsMessage as Message };
export { agentsPolicies as policies, receiveAgentsMessage as receive };
