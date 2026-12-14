// The Inbox Domain's actor queue (backend-actor): the union of its aspects' messages, their
// policies, and the dispatch by prefix. No aspect has queued work yet: `slots/settle`,
// `wake/judge`, `push/drain` and `retention/prune` join with their aspects (program
// projects/platform/notebooks/inbox-domain.md, "The actor queue").
import type * as Queue from "../queue/queue";
import type * as Inbox from "./inbox";

/** Every message an Inbox queues. */
type InboxMessage = never;

/** Each message type's kind, reason and cost. */
const inboxPolicies: Queue.Policies<InboxMessage> = {};

/** Dispatch a message to the aspect its prefix names. */
async function receiveInboxMessage(
  _access: Queue.ReceiveAccess<Inbox.Context>,
  message: InboxMessage,
): Promise<void> {
  throw new Error("Unknown actor-queue prefix: " + String(message));
}

export type { InboxMessage as Message };
export { inboxPolicies as policies, receiveInboxMessage as receive };
