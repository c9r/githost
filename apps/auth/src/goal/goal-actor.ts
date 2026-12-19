// The goal aspect's queued work: telling a supervisor that the agent says its goal is done, or that
// their call on it was overruled (goal/message), after the request that did it.
import type * as Queue from "@githost/lib/queue";
import type * as Account from "../account/account.ts";
import * as GoalOps from "./goal-ops.ts";

/** Tell `to` something `from` did about this agent's goal; `attempt`: failures before it. */
interface GoalMessage {
  readonly type: "goal/message";
  /** The message's id in their Inbox: a repeat lands once. */
  readonly id: string;
  readonly to: number;
  readonly from: number;
  readonly at: number;
  readonly text: string;
  readonly attempt?: number | undefined;
}

const goalPolicies: Queue.Policies<GoalMessage> = {
  "goal/message": {
    kind: "must-not-be-lost",
    why: "An agent that says its goal is done waits on its supervisor, and only this tells them: lost, both wait for good. Queued so the claim and the call make no call for it, and so a failed send is tried again with backoff. The receiver never throws: a send that may pass later queues its own successor; one refused for good is logged and let go. Its id makes a repeat land once.",
    cost: 1,
  },
};

async function receiveGoalMessage(
  access: Queue.ReceiveAccess<Account.Context>,
  message: GoalMessage,
): Promise<void> {
  await GoalOps.tellMessage(access.context, message);
}

export type { GoalMessage, GoalMessage as Message };
export { goalPolicies as policies, receiveGoalMessage as receive };
