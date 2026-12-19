// The tree aspect's queued work: a revocation's saga (tree/step), which tells the listing this
// account's mark and revokes its children a page at a time, under TreeState's queued mark.
import * as Queue from "@githost/lib/queue";
import type * as Account from "../account/account.ts";
import * as TreeOps from "./tree-ops.ts";

/** One step of what a revoke or a restore owes: the listing, then a page of the cascade. */
interface TreeStepMessage {
  readonly type: "tree/step";
}

/** A notice to whoever the agent answered to: its retirement, once its hand-back is done, or its adoption. */
interface TreeNoticeMessage extends TreeOps.TreeNotice {
  readonly type: "tree/notice";
}

type TreeMessage = TreeStepMessage | TreeNoticeMessage;

const treePolicies: Queue.Policies<TreeMessage> = {
  "tree/step": {
    kind: "must-not-be-lost",
    why: "A revoked account's agents must all be revoked, and its listing must say so: nothing else carries the cascade or the mark if this is lost. Queued because the cascade is too wide for a request and a failed call is tried again with backoff. TreeState keeps the work and the queued mark; the receiver never throws, and queues its own successor while anything is owed.",
    cost: TreeOps.STEP_COST,
  },
  "tree/notice": {
    kind: "must-not-be-lost",
    why: "The one line that says what a retirement left its creator, and what it couldn't (nothing else counts the items left unassigned), or that someone adopted their agent. Queued with the hand-back's last page, or with the adoption. The receiver never throws: a failure queues its own successor with backoff, and one refused for good is let go.",
    cost: 1,
  },
};

async function receiveTreeMessage(
  access: Queue.ReceiveAccess<Account.Context>,
  message: TreeMessage,
): Promise<void> {
  switch (message.type) {
    case "tree/step":
      return await TreeOps.step(access.context);
    case "tree/notice":
      return await TreeOps.tellNotice(access.context, message);
    default:
      return Queue.unknownMessage(message);
  }
}

export type { TreeMessage as Message };
export { treePolicies as policies, receiveTreeMessage as receive };
