// The views aspect's queued work: one delivery per home at a time, under the cursor's due_at mark
// (views-ops.ts scheduleDelivery).
import * as Queue from "@githost/lib/queue";
import type * as Tenant from "../tenant.ts";
import * as AgentReachOps from "./agent-reach-ops.ts";
import * as ViewsOps from "./views-ops.ts";

/** Deliver what `home` hasn't acked; `attempt` counts the failures before it. */
interface ViewsDeliverMessage {
  readonly type: "views/deliver";
  readonly home: number;
  readonly attempt: number;
}

/** Write the marked agents' repository counts to the directory (agent-reach-ops.ts). */
interface ViewsAgentReachMessage {
  readonly type: "views/agent-reach";
}

type ViewsMessage = ViewsDeliverMessage | ViewsAgentReachMessage;

const viewsPolicies: Queue.Policies<ViewsMessage> = {
  "views/deliver": {
    kind: "must-not-be-lost",
    why: "The items wait in views_out until acked, and nothing else delivers them if this is lost: a home would keep reading an org its account left. The receiver never throws: a failed call queues its own successor with backoff.",
    cost: 1,
    rows: { read: 40, written: 12 },
  },
  "views/agent-reach": {
    kind: "must-not-be-lost",
    why: "The marks wait in agent_reach_marks until written, and only this writes them: lost, an agent's count on the administrators' list stays stale until its next grant change. The receiver never throws: a failed write marks them again and queues its own successor a minute on.",
    cost: 1,
    // A full page by construction (MECHANISMS.md: a use over a list is priced per page): REACH_PAGE
    // (50) agents at about 10 rows read and 2 written each (its mark read and cleared, its account,
    // its count), and a fixed 20 read. A batch holds as many as coalesced, so the round's read 15 to
    // 42. An agent's count reads its own grants, so this holds while an agent reaches few repositories.
    rows: { read: 520, written: 100 },
  },
};

async function receiveViewsMessage(
  access: Queue.ReceiveAccess<Tenant.Context>,
  message: ViewsMessage,
): Promise<void> {
  switch (message.type) {
    case "views/deliver":
      return ViewsOps.deliverQueued(
        access.context,
        message.home,
        message.attempt,
      );
    case "views/agent-reach":
      return AgentReachOps.write(access.context, Date.now());
    default:
      return Queue.unknownMessage(message);
  }
}

export type { ViewsMessage as Message };
export { viewsPolicies as policies, receiveViewsMessage as receive };
