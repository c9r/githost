// The Account DO's actor-queue dispatch (backend-actor): every aspect's messages, by prefix.
import * as BillingActor from "../billing/billing-actor";
import type * as Queue from "./queue/queue";
import type * as Billing from "../billing/billing";

type AccountMessage = BillingActor.Message;

/** What the Account DO hands each aspect's receiver. */
export interface AccountAccess {
  /** Billing's access, or null when billing is off or the account doesn't exist. */
  billing(): Billing.Access | null;
}

/** The message's aspect decides who handles it; an unknown prefix is an error, not an ack. */
async function receiveAccountMessage(
  access: AccountAccess,
  message: Queue.Message,
  row: Queue.Row,
): Promise<Queue.Receipt> {
  const aspect = message.type.slice(0, message.type.indexOf("/"));
  switch (aspect) {
    case "billing":
      return BillingActor.receive(
        access.billing(),
        message as BillingActor.Message,
        row,
      );
    default:
      throw new Error("Unknown actor-queue prefix: " + message.type);
  }
}

export type { AccountMessage as Message };
export { receiveAccountMessage as receive };
