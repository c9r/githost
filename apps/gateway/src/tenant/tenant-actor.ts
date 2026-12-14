// The Tenant Domain's actor queue (backend-actor): the union of its aspects' messages, their
// policies, and the dispatch by prefix. No aspect has queued work yet: `views/deliver` and
// `retention/prune` join with their aspects (program projects/platform/notebooks/tenant-domain.md,
// "The actor queue on Tenant").
import type * as Queue from "../queue/queue";
import type * as Tenant from "./tenant";

/** Every message a Tenant queues. */
type TenantMessage = never;

/** Each message type's kind, reason and cost. */
const tenantPolicies: Queue.Policies<TenantMessage> = {};

/** Dispatch a message to the aspect its prefix names. */
async function receiveTenantMessage(
  _access: { readonly context: Tenant.Context },
  message: TenantMessage,
): Promise<void> {
  throw new Error("Unknown actor-queue prefix: " + String(message));
}

export type { TenantMessage as Message };
export { tenantPolicies as policies, receiveTenantMessage as receive };
