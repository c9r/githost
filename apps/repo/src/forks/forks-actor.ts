// The forks aspect's queued work (forks-ops.ts): `forks/copy-refs`, the fork's copy of its parent's
// refs past the snapshot's first page, one page a step; `forks/sync-outgoing`, a push here told to
// the bases its branch heads pulls in; `forks/follow`, in a base, that push followed by the pulls
// whose authors still read the head; `forks/copy-head`, such a pull's head stored in its base;
// `forks/head-gone`, this repository's deletion told to them.
import * as Queue from "@githost/lib/queue";
import type * as Repo from "../repo/repo.ts";
import * as ForksAdopt from "./forks-adopt.ts";
import * as ForksCopy from "./forks-copy.ts";
import * as ForksOps from "./forks-ops.ts";

type ForksMessage =
  | ForksOps.CopyRefsMessage
  | ForksOps.SyncOutgoingMessage
  | ForksOps.FollowMessage
  | ForksAdopt.AdoptMessage
  | ForksCopy.CopyHeadMessage
  | ForksOps.HeadGoneMessage
  | ForksOps.RecountMessage;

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
    case "forks/adopt":
      return ForksAdopt.adoptStep(access.context, message, Date.now());
    case "forks/copy-head":
      return ForksCopy.copyHeadStep(access.context, message);
    case "forks/follow":
      return ForksOps.followStep(access.context, message, Date.now());
    case "forks/recount":
      return ForksOps.recountStep(access.context, message, Date.now());
    default:
      return Queue.unknownMessage(message);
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
  "forks/adopt": {
    kind: "must-not-be-lost",
    why: "A deleted fork's pulls here: lost, they lose their heads at its purge, and the ledger holds its packs for this repository for good. The first step is the ledger's borrow; then one pull a step: the payer's reserve, the engine's adopt; the last, the ledger's release, its borrow of any needed again, and the engine's delete.",
    cost: 3,
  },
  "forks/copy-head": {
    kind: "must-not-be-lost",
    why: "A fork pull's head, stored in its base: lost, the pull is gone once its author loses the fork, and its row's due time would keep the next copy from being queued. Queued so a fork's push never waits on it. The fork's loan, the payer's reserve, the engine's adopt; a failure schedules its own retry.",
    cost: 3,
  },
  "forks/follow": {
    kind: "must-not-be-lost",
    why: "A head repository's push that pulls here follow: lost, they keep the old head (their diff, checks and mergeability) until the branch moves again. The head's answer of which authors still read it, ≤ 2 calls (MAX_TRACKING authors, 64 a call), and the Tenant's of whom a required review counts the pusher as, 1.",
    cost: 3,
  },
  "forks/head-gone": {
    kind: "must-not-be-lost",
    why: "A deleted or restored repository's pulls into other repositories: lost, those pulls go on asking a deleted one for their head's objects, and lose them at its purge, or show a restored one as deleted. One base a step: its call; a base with more pulls to mark is asked again.",
    cost: 1,
  },
  "forks/recount": {
    kind: "must-not-be-lost",
    why: "The one recount of a repository's fork count: lost, a fork deleted before its parent was told stays counted for good, and the count says more than the list. One call to the directory a step, ≤ 100 rows.",
    cost: 1,
  },
};

export type { ForksMessage as Message };
export { forksPolicies as policies, receiveForksMessage as receive };
