// The session aspect's queued work: telling the agent's owner its compact state, and the runner its
// live session is on (session/listed), so the owner's agents list shows it and pick counts it. One
// message at a time per agent, under SessionState's listed mark (session-ops.ts recompact).
import type * as Queue from "@githost/lib/queue";
import type * as Account from "../account/account.ts";
import * as SessionOps from "./session-ops.ts";

/** Tell the owner the agent's compact state as it stands when this runs. */
interface SessionListedMessage {
  readonly type: "session/listed";
}

type SessionMessage = SessionListedMessage;

const sessionPolicies: Queue.Policies<SessionMessage> = {
  "session/listed": {
    kind: "may-be-dropped",
    why: "A report the next supersedes: it reads the state when it runs, and clears its mark first, so a change after a dropped one queues another.",
    cost: 1,
  },
};

async function receiveSessionMessage(
  access: Queue.ReceiveAccess<Account.Context>,
  message: SessionMessage,
): Promise<void> {
  switch (message.type) {
    case "session/listed":
      await SessionOps.tellListed(access.context);
      return;
  }
}

export type {
  SessionMessage as Message,
  SessionListedMessage as ListedMessage,
};
export { sessionPolicies as policies, receiveSessionMessage as receive };
