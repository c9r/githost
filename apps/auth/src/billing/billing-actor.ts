// The billing aspect's queued work: a Stripe event, applied one at a time (billing-ops.ts).
import type * as Queue from "@githost/lib/queue";
import type * as Account from "../account/account.ts";
import type * as Plan from "../plan/plan.ts";
import * as BillingOps from "./billing-ops.ts";

/** Apply one accepted Stripe event: re-read its subscription and set the plan it entitles. */
interface BillingStripeMessage {
  readonly type: "billing/stripe";
  readonly event: Plan.BillingEventPointer;
}

type BillingMessage = BillingStripeMessage;

const billingPolicies: Queue.Policies<BillingMessage> = {
  "billing/stripe": {
    kind: "must-not-be-lost",
    why: "A paid or lapsed subscription moves the payer's plan only through this: Stripe has its answer already and won't send the event again. Queued because Stripe delivers in no order, so events are applied one at a time from Stripe's current state, and a Stripe outage is retried for as long as Stripe retries its own deliveries.",
    // Stripe's subscription read, and the plan's delivery to the Tenant.
    cost: 2,
    // 10 s doubling to 6 h: about three and a half days in all, as long as Stripe retries.
    retry: { attempts: 24, baseMs: 10_000, capMs: 6 * 3600_000 },
  },
};

async function receiveBillingMessage(
  access: Queue.ReceiveAccess<Account.Context>,
  message: BillingMessage,
): Promise<void> {
  await BillingOps.applyEvent(access.context, message.event);
}

export type { BillingMessage as Message };
export { billingPolicies as policies, receiveBillingMessage as receive };
