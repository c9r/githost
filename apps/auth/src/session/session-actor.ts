// The session aspect's queued work: telling the agent's owner its compact state, and the runner its
// live session is on (session/listed), so the owner's agents list shows it and pick counts it. One
// message at a time per agent, under SessionState's listed mark (session-ops.ts recompact), which
// stays set until the owner has the generation told (session-ops.ts tellListed).
import type * as Queue from "@githost/lib/queue";
import type * as Account from "../account/account.ts";
import * as SessionOps from "./session-ops.ts";

/** Tell the owner the agent's compact state as it stands when this runs; `attempt`: failures before it. */
interface SessionListedMessage {
  readonly type: "session/listed";
  readonly attempt?: number | undefined;
}

type SessionMessage = SessionListedMessage;

const sessionPolicies: Queue.Policies<SessionMessage> = {
  "session/listed": {
    kind: "must-not-be-lost",
    why: "The owner's list and pick count the agent as it was last told, and nothing else tells it if this is lost: an agent whose last change was its end would count as running for good. So the mark stays set until the owner has the generation told. Queued because a failed push is tried again with backoff. The receiver never throws: a failed or overtaken push queues its own successor.",
    cost: 1,
  },
};

async function receiveSessionMessage(
  access: Queue.ReceiveAccess<Account.Context>,
  message: SessionMessage,
): Promise<void> {
  // One message type so far: session/listed.
  await SessionOps.tellListed(access.context, message.attempt ?? 0);
}

export type {
  SessionMessage as Message,
  SessionListedMessage as ListedMessage,
};
export { sessionPolicies as policies, receiveSessionMessage as receive };
