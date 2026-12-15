// The forks aspect's queued work: `forks/copy-refs`, the fork's copy of its parent's refs past the
// snapshot's first page, one page a step (forks-ops.ts).
import type * as Queue from "@githost/lib/queue";
import type * as Repo from "../repo/repo.ts";
import * as ForksOps from "./forks-ops.ts";

type ForksMessage = ForksOps.CopyRefsMessage;

async function receiveForksMessage(
  access: Queue.ReceiveAccess<Repo.Context>,
  message: ForksMessage,
): Promise<void> {
  // One message type: forks/copy-refs.
  return ForksOps.copyRefsStep(access.context, message, Date.now());
}

const forksPolicies: Queue.Policies<ForksMessage> = {
  "forks/copy-refs": {
    kind: "must-not-be-lost",
    why: "A fork whose copy stops has only some of its parent's branches and tags, and nothing would finish it. One page from the parent, and the ledger's borrow when the page met a newer pack.",
    cost: 2,
  },
};

export type { ForksMessage as Message };
export { forksPolicies as policies, receiveForksMessage as receive };
