// The views aspect's queued work: one delivery per home at a time, under the cursor's due_at mark
// (views-ops.ts scheduleDelivery).
import type * as Queue from "@githost/lib/queue";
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
    why: "The marks wait on agent_reach_counts until written, and a repository listed or unlisted waits in agent_reach_repos until its agents are moved, and only this does either: lost, an agent's count on the administrators' list stays stale, and wrong for a repository's agents, until the next request queues it again. The receiver never throws: a failed write marks them again and queues its own successor a minute on.",
    cost: 1,
    // A full page by construction (MECHANISMS.md: a use over a list is priced per page): a page of a
    // repository's agents moved, if one is listed or unlisted (at most 12 R and 2 W each: views
    // 0016's cascade), then REACH_PAGE marked agents written at 4 R and 1 W each (its mark read and
    // cleared, its account, its kept count: one row, however many repositories it reaches), and a
    // fixed 30 read and 14 written.
    rows: {
      read: AgentReachOps.REACH_PAGE * (12 + 4) + 30,
      written: AgentReachOps.REACH_PAGE * (2 + 1) + 14,
    },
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
  }
}

export type { ViewsMessage as Message };
export { viewsPolicies as policies, receiveViewsMessage as receive };
