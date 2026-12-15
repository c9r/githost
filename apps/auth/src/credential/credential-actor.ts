// The credential aspect's queued work: retention of ended personal tokens (docs/RETENTION.md), on the
// Account's actor queue. Scheduled (they go 90 days after they end), so it's queued; one message
// at a time per account, under the aspect's wake mark (credential-ops.ts scheduleRetention).
import type * as Queue from "@githost/lib/queue";
import type * as Account from "../account/account.ts";
import * as CredentialOps from "./credential-ops.ts";

/** Delete a page of ended tokens, if the mark's generation is still this one's. */
interface CredentialRetentionMessage {
  readonly type: "credential/retention";
  readonly generation: number;
}

type CredentialMessage = CredentialRetentionMessage;

const credentialPolicies: Queue.Policies<CredentialMessage> = {
  "credential/retention": {
    kind: "may-be-dropped",
    why: "Scheduled for when ended tokens fall due. It clears its mark first, so a dropped message's work is redone by the next revocation or expiring token, which sets the mark again.",
    cost: 0,
  },
};

async function receiveCredentialMessage(
  access: Queue.ReceiveAccess<Account.Context>,
  message: CredentialMessage,
): Promise<void> {
  // One message type so far: credential/retention.
  CredentialOps.retain(access.context, message.generation, Date.now());
}

export type {
  CredentialMessage as Message,
  CredentialRetentionMessage as RetentionMessage,
};
export { credentialPolicies as policies, receiveCredentialMessage as receive };
