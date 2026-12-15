// The usage aspect's queued work: telling a goal's repository what an agent spent on it (program #389;
// usage-goal-ops.ts), and a rule's repository what it spent in the sessions that rule started
// (githost#114; usage-cause-ops.ts).
import type * as Queue from "@githost/lib/queue";
import type * as Account from "../account/account.ts";
import * as UsageCauseOps from "./usage-cause-ops.ts";
import * as UsageGoalOps from "./usage-goal-ops.ts";

type UsageMessage = UsageGoalOps.GoalMessage | UsageCauseOps.CauseMessage;

const usagePolicies: Queue.Policies<UsageMessage> = {
  "usage/goal": {
    kind: "may-be-dropped",
    why: "It sends running totals, read when it runs: a dropped one is made good by the agent's next spend on that goal, which queues another with the totals so far. Queued so a spend answers without waiting on the repository; one waiting takes in the spends after it.",
    cost: UsageGoalOps.GOAL_COST,
  },
  "usage/cause": {
    kind: "may-be-dropped",
    why: "It sends running totals, read when it runs: a dropped one is made good by the agent's next spend in a session that rule started, which queues another with the totals so far. Queued so a spend answers without waiting on the repository; one waiting takes in the spends after it.",
    cost: UsageCauseOps.CAUSE_COST,
  },
};

async function receiveUsageMessage(
  access: Queue.ReceiveAccess<Account.Context>,
  message: UsageMessage,
): Promise<void> {
  if (message.type === "usage/cause")
    await UsageCauseOps.tellCause(access.context, message);
  else await UsageGoalOps.tellGoal(access.context, message);
}

export type { UsageMessage as Message };
export { receiveUsageMessage as receive, usagePolicies as policies };
