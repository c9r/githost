// The billing aspect's types: a payer (a person or an organization) buys a plan through Stripe
// Checkout, manages it in Stripe's customer portal, and Stripe's events move its plan. Ported from
// gateway's billing with behavior kept. Off unless the operator configured Stripe
// (billing-stripe.ts stripeConfig). The plan itself is the plan aspect's; billing decides which
// plan the subscriptions entitle. Its wire types are plan.ts's (Plan.BillingView and the rest).

/** Metadata keys githost sets on the customer, the Checkout Session and the subscription. */
const META_ACCOUNT = "githost_account";
const META_ACCOUNT_ID = "githost_account_id";

/** Statuses that keep the paid plan. past_due: Stripe is still retrying the payment. */
const ENTITLED_STATUSES: readonly string[] = ["active", "trialing", "past_due"];

/** The payer's billing row: the Stripe customer recorded before its first Checkout Session. */
type BillingVal = {
  readonly accountId: number;
  readonly customerId: string;
  readonly paymentFailedAt: number | null;
  readonly createdAt: number;
};

/** A subscription as Stripe last said it was (re-read on every event). */
type BillingSubscriptionVal = {
  readonly accountId: number;
  readonly subscriptionId: string;
  readonly status: string;
  readonly priceId: string | null;
  /** 1 or 0. */
  readonly cancelAtPeriodEnd: number;
  readonly currentPeriodEnd: number | null;
  readonly created: number;
  readonly updatedAt: number;
};

/** A Stripe event the payer accepted, by id: applied once. */
type BillingEventVal = {
  readonly accountId: number;
  readonly eventId: string;
  readonly type: string;
  /** queued, applied, refused: … */
  readonly outcome: string;
  readonly receivedAt: number;
};

export type {
  BillingVal as Val,
  BillingSubscriptionVal as SubscriptionVal,
  BillingEventVal as EventVal,
};
export { ENTITLED_STATUSES, META_ACCOUNT, META_ACCOUNT_ID };
