// The Account Domain's actor queue, composed (backend-actor): every aspect's message union and
// policies, and the receiver that dispatches by type prefix to the owning aspect.
import type * as Queue from "@githost/lib/queue";
import * as CredentialActor from "../credential/credential-actor.ts";
import type * as Account from "./account.ts";

type AccountMessage = CredentialActor.Message;

const accountPolicies: Queue.Policies<AccountMessage> = {
  ...CredentialActor.policies,
};

async function receiveAccountMessage(
  access: Queue.ReceiveAccess<Account.Context>,
  message: AccountMessage,
): Promise<void> {
  if (message.type.startsWith("credential/"))
    return await CredentialActor.receive(access, message);
}

export type { AccountMessage as Message };
export { accountPolicies as policies, receiveAccountMessage as receive };
