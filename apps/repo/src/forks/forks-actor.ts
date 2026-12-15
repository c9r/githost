// The forks aspect's queued work (forks-ops.ts): `forks/copy-refs`, the fork's copy of its parent's
// refs past the snapshot's first page, one page a step; `forks/sync-outgoing`, a push here told to
// the bases its branch heads pulls in; `forks/head-gone`, this repository's deletion told to them.
import type * as Queue from "@githost/lib/queue";
import type * as Repo from "../repo/repo.ts";
import * as ForksOps from "./forks-ops.ts";

type ForksMessage =
  | ForksOps.CopyRefsMessage
  | ForksOps.SyncOutgoingMessage
  | ForksOps.HeadGoneMessage;

async function receiveForksMessage(
  access: Queue.ReceiveAccess<Repo.Context>,
  message: ForksMessage,
): Promise<void> {
  switch (message.type) {
    case "forks/copy-refs":
      return ForksOps.copyRefsStep(access.context, message, Date.now());
    case "forks/sync-outgoing":
      return ForksOps.syncOutgoingStep(access.context, message);
    case "forks/head-gone":
      return ForksOps.headGoneStep(access.context, message);
  }
}

const forksPolicies: Queue.Policies<ForksMessage> = {
  "forks/copy-refs": {
    kind: "must-not-be-lost",
    why: "A fork whose copy stops has only some of its parent's branches and tags, and nothing would finish it. One page from the parent, and the ledger's borrow when the page met a newer pack.",
    cost: 2,
  },
  "forks/sync-outgoing": {
    kind: "must-not-be-lost",
    why: "A fork's push to a branch that heads pulls elsewhere: lost, those pulls keep the old head (their diff, checks and mergeability) until the branch moves again. One call to each of ≤ 3 bases; the rest go to the next step.",
    cost: 3,
  },
  "forks/head-gone": {
    kind: "must-not-be-lost",
    why: "A deleted repository's pulls into other repositories: lost, those pulls go on asking it for their head's objects, and lose them at its purge, instead of keeping them and showing the head as deleted. One base a step: its call, then the ledger's borrow; a base with more pulls to mark is asked again.",
    cost: 2,
  },
};

export type { ForksMessage as Message };
export { forksPolicies as policies, receiveForksMessage as receive };
