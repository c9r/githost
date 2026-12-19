// The credential aspect's queued work, on the Account's actor queue, all of it scheduled: retention of
// ended personal tokens (docs/RETENTION.md), 90 days after they end, one message at a time per
// account under the aspect's wake mark (credential-ops.ts scheduleRetention); and the warning before
// agents' tokens run out (ending-ops.ts).
import * as Queue from "@githost/lib/queue";
import type * as Account from "../account/account.ts";
import * as CredentialOps from "./credential-ops.ts";
import type * as Credential from "./credential.ts";
import * as EndingOps from "./ending-ops.ts";

/** Delete a page of ended tokens, if the mark's generation is still this one's. */
interface CredentialRetentionMessage {
  readonly type: "credential/retention";
  readonly generation: number;
}

/** An agent looks at whether its tokens are about to end, if this is still its wake's generation. */
interface CredentialEndingMessage {
  readonly type: "credential/ending";
  readonly generation: number;
}

/** A person's one notice for the agents whose tokens end together at `endsAt`. */
interface CredentialEndingNoticeMessage {
  readonly type: "credential/ending-notice";
  readonly endsAt: number;
  readonly warning: Credential.EndingWarning;
}

/** A person's press to carry agents on: the next of them (ending-ops.ts carryStep). */
interface CredentialCarryMessage {
  readonly type: "credential/carry";
  /** The last agent this pass asked. */
  readonly after: number;
}

type CredentialMessage =
  | CredentialCarryMessage
  | CredentialRetentionMessage
  | CredentialEndingMessage
  | CredentialEndingNoticeMessage;

const credentialPolicies: Queue.Policies<CredentialMessage> = {
  "credential/retention": {
    kind: "may-be-dropped",
    why: "Scheduled for when ended tokens fall due. It clears its mark first, so a dropped message's work is redone by the next revocation or expiring token, which sets the mark again.",
    cost: 0,
  },
  "credential/carry": {
    kind: "must-not-be-lost",
    why: "Queued with the press that marked the agents (EndingAgent's until), which nothing else carries on. The receiver never throws, and queues its own successor while any is marked.",
    cost: EndingOps.CARRY_COST,
  },
  "credential/ending": {
    kind: "must-not-be-lost",
    why: "Nothing else tells a person that an agent's tokens are about to run out. TokenEndingWake keeps its time and generation; the receiver never throws, and queues its own successor until the tokens end.",
    cost: EndingOps.WAKE_COST,
  },
  "credential/ending-notice": {
    kind: "must-not-be-lost",
    why: "Queued with the first of a group's EndingAgent rows, which the later ones count on: without it, none of the group is told of. Local writes only; its delivery is notice/page's.",
    cost: 0,
  },
};

async function receiveCredentialMessage(
  access: Queue.ReceiveAccess<Account.Context>,
  message: CredentialMessage,
): Promise<void> {
  const { context } = access;
  const now = Date.now();
  switch (message.type) {
    case "credential/retention":
      CredentialOps.retain(context, message.generation, now);
      return;
    case "credential/carry":
      await EndingOps.carryStep(context, message.after);
      return;
    case "credential/ending":
      await EndingOps.wake(context, message.generation, now);
      return;
    case "credential/ending-notice":
      EndingOps.tell(context, message.endsAt, message.warning, now);
      return;
    default:
      return Queue.unknownMessage(message);
  }
}

export type {
  CredentialMessage as Message,
  CredentialRetentionMessage as RetentionMessage,
};
export { credentialPolicies as policies, receiveCredentialMessage as receive };
