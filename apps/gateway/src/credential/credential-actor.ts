// The credential aspect's queued work: retention of ended personal tokens (docs/RETENTION.md),
// behind a wake mark on CredentialRetention (account-domain.md, "5, redrawn").

import type * as Account from "../account/account";
import type * as Queue from "../queue/queue";
import * as CredentialOps from "./credential-ops";

/** Delete a page of tokens that ended over 90 days ago; `generation` is the mark's when it was queued. */
interface CredentialRetentionMessage {
  readonly type: "credential/retention";
  readonly generation: number;
}

type CredentialMessage = CredentialRetentionMessage;

const credentialPolicies: Queue.Policies<CredentialMessage> = {
  "credential/retention": {
    kind: "may-be-dropped",
    why:
      "a pointer at the ended tokens, behind the CredentialRetention mark: the handler clears the " +
      "mark before anything that can fail, so a drop leaves it unset and the next ended token " +
      "re-arms it. Queued because it's scheduled (90 days after a token ends).",
    cost: 0,
  },
};

function receiveCredentialMessage(
  access: Account.ContextAccess,
  message: CredentialMessage,
): Promise<void> {
  // One type today; the composing dispatch already refused any other prefix.
  CredentialOps.retain(access, message.generation, Date.now());
  return Promise.resolve();
}

export type {
  CredentialMessage as Message,
  CredentialRetentionMessage as RetentionMessage,
};
export { receiveCredentialMessage as receive, credentialPolicies as policies };
