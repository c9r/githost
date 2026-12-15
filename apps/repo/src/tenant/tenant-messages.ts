// The Tenant Domain's actor queue: every aspect's messages, dispatched by prefix (backend-actor).
// Today that's retention's scheduled prune.
import type * as Queue from "@githost/lib/queue";
import * as RetentionActor from "./retention/retention-actor.ts";
import type * as Tenant from "./tenant.ts";

type TenantMessage = RetentionActor.Message;

async function receiveTenantMessage(
  access: Queue.ReceiveAccess<Tenant.Context>,
  message: TenantMessage,
): Promise<void> {
  const slash = message.type.indexOf("/");
  const aspect = slash === -1 ? undefined : message.type.slice(0, slash);
  switch (aspect) {
    case "retention":
      return RetentionActor.receive(access, message);
    default:
      throw new Error("Unknown actor-queue prefix: " + message.type);
  }
}

const tenantPolicies: Queue.Policies<TenantMessage> = {
  ...RetentionActor.policies,
};

export type { TenantMessage as Message };
export { tenantPolicies as policies, receiveTenantMessage as receive };
