// The agents aspect's queued work: a member who left an organization, whose tokens for its agents
// end a page at a time (agents-left-ops.ts), under MemberLeft's cursor.
import * as Queue from "@githost/lib/queue";
import type * as Account from "../account/account.ts";
import * as QueueSql from "@githost/lib/queue-sql";
import * as AgentsLeftOps from "./agents-left-ops.ts";
import * as AgentsRetellOps from "./agents-retell-ops.ts";
import * as AgentsSql from "./agents-sql.ts";

/** One step of a member's leaving: a page of the organization's agents. */
interface AgentsMemberLeftMessage {
  readonly type: "agents/member-left";
  readonly memberId: number;
}

/**
 * One page of a subtree's move, at the owner: those still below `from` go below `to` (a retire's
 * children moving up, or a reassign). Rows only, no calls.
 */
interface AgentsRepathMessage {
  readonly type: "agents/repath";
  readonly from: string;
  readonly to: string;
}

type AgentsMessage =
  | AgentsMemberLeftMessage
  | AgentsRepathMessage
  | AgentsRetellOps.RetellMessage;

const agentsPolicies: Queue.Policies<AgentsMessage> = {
  "agents/retell": {
    kind: "must-not-be-lost",
    why: "Queued once, at the owner's wake after agents/0013 and 0014: nothing else has an agent at rest tell its home its run and spend, or that it retired long ago. One call per agent, RETELL_PAGE a message; AgentsRetell keeps the cursor, and the receiver queues its own successor. An agent that can't answer now gets a message of its own, which throws until it does; asking again is harmless.",
    cost: AgentsRetellOps.RETELL_PAGE,
  },
  "agents/member-left": {
    kind: "must-not-be-lost",
    why: "Queued with the leaving's row: nothing else ends the tokens a departed member made for the organization's agents. MemberLeft keeps the cursor; the receiver never throws, and queues its own successor while agents are left.",
    cost: AgentsLeftOps.MEMBER_LEFT_COST,
  },
  "agents/repath": {
    kind: "must-not-be-lost",
    why: "Queued with the move's mark: nothing else brings the paths below a moved agent under its new one, and the tree reads them in path order. A page per alarm, so a subtree of any size costs a fixed amount per invocation; the receiver queues its own successor while a page comes back full, and never throws (rows only).",
    cost: 0,
  },
};

async function receiveAgentsMessage(
  access: Queue.ReceiveAccess<Account.Context>,
  message: AgentsMessage,
): Promise<void> {
  switch (message.type) {
    case "agents/member-left":
      await AgentsLeftOps.step(access.context, message.memberId);
      return;
    case "agents/retell":
      await AgentsRetellOps.retell(access.context, message);
      return;
    case "agents/repath": {
      const { sql } = access.context;
      if (AgentsSql.repathPage(sql, message))
        QueueSql.enqueue(
          sql,
          { type: "agents/repath", from: message.from, to: message.to },
          { priority: Queue.PRIORITY_BACKGROUND },
        );
      return;
    }
    default:
      return Queue.unknownMessage(message);
  }
}

export type { AgentsMessage as Message };
export { agentsPolicies as policies, receiveAgentsMessage as receive };
