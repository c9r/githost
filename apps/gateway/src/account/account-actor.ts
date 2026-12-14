// The Account Domain's queued work: every aspect's messages, dispatched by prefix (backend-actor).

import * as CredentialActor from "../credential/credential-actor";
import type * as Queue from "../queue/queue";
import type * as Account from "./account";

type AccountMessage = CredentialActor.Message;

/** Every type's policy, so a type left out doesn't compile. */
const accountPolicies: Queue.Policies<AccountMessage> = {
  ...CredentialActor.policies,
};

async function receiveAccountMessage(
  access: Account.ContextAccess,
  message: AccountMessage,
): Promise<void> {
  const slash = message.type.indexOf("/");
  const aspect = slash === -1 ? undefined : message.type.slice(0, slash);
  switch (aspect) {
    case "credential":
      await CredentialActor.receive(access, message);
      return;
    default:
      throw new Error("Unknown actor-queue prefix: " + message.type);
  }
}

export type { AccountMessage as Message };
export { receiveAccountMessage as receive, accountPolicies as policies };
