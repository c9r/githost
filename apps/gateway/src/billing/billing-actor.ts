// Billing's actor-queue messages (backend-actor): Stripe events, applied one at a time.
import type * as Queue from "../accounts/queue/queue";
import type * as Billing from "./billing";
import * as BillingOps from "./billing-ops";
import * as BillingStripe from "./billing-stripe";

type BillingMessage = ApplyEventMessage;

interface ApplyEventMessage {
  readonly type: "billing/apply-event";
  readonly event: Billing.EventPointer;
}

/** Retries while Stripe can't be read: 10 s doubling to 6 h, about three and a half days in all (as long as Stripe retries its own deliveries). */
const MAX_ATTEMPTS = 24;
const retryDelay = (attempts: number): number =>
  Math.min(10_000 * 2 ** attempts, 6 * 3600_000);

async function receiveBillingMessage(
  access: Billing.Access | null,
  message: BillingMessage,
  row: Queue.Row,
): Promise<Queue.Receipt> {
  switch (message.type) {
    case "billing/apply-event": {
      // Billing switched off (or the account gone) since the event was queued: nothing to apply.
      if (!access) return { done: true };
      try {
        await BillingOps.applyEvent(access, message.event);
        return { done: true };
      } catch (e) {
        if (!(e instanceof BillingStripe.StripeError)) throw e;
        if (row.attempts + 1 >= MAX_ATTEMPTS) {
          BillingOps.failEvent(access, message.event, e.message);
          return { done: true };
        }
        console.warn(
          "stripe " +
            message.event.id +
            ": attempt " +
            (row.attempts + 1) +
            ": " +
            e.message,
        );
        return { done: false, retryAt: Date.now() + retryDelay(row.attempts) };
      }
    }
  }
}

export type { BillingMessage as Message, ApplyEventMessage };
export { receiveBillingMessage as receive };
