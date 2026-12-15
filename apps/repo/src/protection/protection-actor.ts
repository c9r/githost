// The protection aspect's queued work: protection/changed, the paged redo of what was computed under
// a rule that has just been written or removed (protection-ops.ts changedStep).
import type * as Queue from "@githost/lib/queue";
import type * as Repo from "../repo/repo.ts";
import * as ProtectionOps from "./protection-ops.ts";

/** Where a protection/changed step starts: after `pulls` (null once they're done), then after `bases`. */
interface ProtectionCursor {
  /** The open pulls' cursor, by number; null when the pulls are done and the queues page. */
  readonly pulls: number | null;
  /** The merge queues' cursor, by base name. */
  readonly bases: string;
}

interface ProtectionChangedMessage extends ProtectionCursor {
  readonly type: "protection/changed";
  /** The normalized pattern whose rule changed. */
  readonly pattern: string;
}

type ProtectionMessage = ProtectionChangedMessage;

function receiveProtectionMessage(
  receive: Queue.ReceiveAccess<Repo.Context>,
  message: ProtectionMessage,
): Promise<void> {
  const access: Repo.ContextAccess = {
    context: receive.context,
    claims: undefined,
    iss: undefined,
  };
  // One message type so far: protection/changed.
  ProtectionOps.changedStep(access, message, Date.now());
  return Promise.resolve();
}

const protectionPolicies: Queue.Policies<ProtectionMessage> = {
  "protection/changed": {
    kind: "may-be-dropped",
    why: "Pages the pulls and merge queues a rule covers into merge/compute and the queue's settle, so no step grows with them. Local SQL only. A lost page leaves those pulls' code owners and auto-merge on the old rule until their next push or base move; can(), pushes and the merge gate read the rule live and never wait on it.",
    cost: 0,
  },
};

export type {
  ProtectionMessage as Message,
  ProtectionChangedMessage as ChangedMessage,
  ProtectionCursor as Cursor,
};
export { receiveProtectionMessage as receive, protectionPolicies as policies };
