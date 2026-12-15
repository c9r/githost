// The tree aspect's queued work: a revocation's saga (tree/step), which tells the listing this
// account's mark and revokes its children a page at a time, under TreeState's queued mark.
import type * as Queue from "@githost/lib/queue";
import type * as Account from "../account/account.ts";
import * as TreeOps from "./tree-ops.ts";

/** One step of what a revoke or a restore owes: the listing, then a page of the cascade. */
interface TreeStepMessage {
  readonly type: "tree/step";
}

type TreeMessage = TreeStepMessage;

const treePolicies: Queue.Policies<TreeMessage> = {
  "tree/step": {
    kind: "must-not-be-lost",
    why: "A revoked account's agents must all be revoked, and its listing must say so: nothing else carries the cascade or the mark if this is lost. Queued because the cascade is too wide for a request and a failed call is tried again with backoff. TreeState keeps the work and the queued mark; the receiver never throws, and queues its own successor while anything is owed.",
    cost: TreeOps.STEP_COST,
  },
};

async function receiveTreeMessage(
  access: Queue.ReceiveAccess<Account.Context>,
  _message: TreeMessage,
): Promise<void> {
  await TreeOps.step(access.context);
}

export type { TreeMessage as Message };
export { treePolicies as policies, receiveTreeMessage as receive };
