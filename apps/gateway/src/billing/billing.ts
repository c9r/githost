// Billing, an aspect of the Account DO: types.
//
// An account (a person or an org) buys a plan through Stripe Checkout, manages it in Stripe's
// customer portal, and Stripe's webhooks move its plan. All of it is off unless the operator
// configured Stripe (billing-stripe.ts stripeConfig). The plan itself is the plans
// aspect's (applyPlan); billing decides which plan the subscriptions entitle.
import type {
  DurableObjectStorage,
  SqlStorage,
} from "@cloudflare/workers-types";
import type { AccountInfo } from "../accounts/account";
import type { Env } from "../env";
import type { StripeConfig } from "./billing-stripe";

/** Metadata keys githost sets on the customer, the Checkout Session and the subscription. */
export const META_ACCOUNT = "githost_account";
export const META_ACCOUNT_ID = "githost_account_id";

/** Statuses that keep the paid plan. past_due: Stripe is still retrying the payment. */
export const ENTITLED_STATUSES = ["active", "trialing", "past_due"] as const;

/** Everything a billing operation runs with, inside the account's DO. */
export interface Access {
  readonly env: Env;
  readonly sql: SqlStorage;
  readonly storage: DurableObjectStorage;
  readonly account: AccountInfo;
  readonly stripe: StripeConfig;
  /**
   * Tell the account's people (the person, or an org's owners) in their inbox, linking to the
   * plan page; `event` dedupes (Account.accountNotice). A courtesy: it never throws.
   */
  readonly notice: (title: string, event: string) => Promise<void>;
}

/** The account's billing row: the Stripe customer recorded before its first Checkout Session. */
export interface Val {
  readonly accountId: number;
  readonly customerId: string;
  readonly paymentFailedAt: number | null;
  readonly createdAt: number;
}

/** A subscription as Stripe last said it was (re-read on every event). */
export interface SubscriptionRef {
  readonly accountId: number;
  readonly subscriptionId: string;
}
export interface SubscriptionVal extends SubscriptionRef {
  readonly status: string;
  readonly priceId: string | null;
  readonly cancelAtPeriodEnd: number;
  readonly currentPeriodEnd: number | null;
  readonly created: number;
  readonly updatedAt: number;
}

/** A Stripe event the account accepted, by id: applied once. */
export interface EventVal {
  readonly accountId: number;
  readonly eventId: string;
  readonly type: string;
  /** queued, applied, refused: …, failed: … */
  readonly outcome: string;
  readonly receivedAt: number;
}

/** What the gateway read from a verified event: enough to find and check, nothing to trust. */
export interface EventPointer {
  readonly id: string;
  readonly type: string;
  /** The customer on the event's object. */
  readonly customer: string | null;
  readonly subscription: string | null;
  /** The account id from metadata, when there (it must be this account's). */
  readonly accountId: string | null;
}

export type Acceptance =
  | { readonly outcome: "queued" }
  | { readonly outcome: "duplicate" }
  | { readonly outcome: "ignored"; readonly reason: string }
  | { readonly outcome: "refused"; readonly reason: string };

export interface CheckoutStart {
  readonly plan: string;
  readonly successUrl: string;
  readonly cancelUrl: string;
}

/** What the billing page shows. */
export interface View {
  readonly plan: string;
  /** Plans the account can choose: name, label, description, and whether Checkout sells it. */
  readonly plans: readonly {
    name: string;
    label: string;
    price: string | null;
    description: string | null;
    purchasable: boolean;
  }[];
  readonly hasCustomer: boolean;
  readonly subscription: {
    status: string;
    plan: string | null;
    cancelAtPeriodEnd: boolean;
    currentPeriodEnd: number | null;
  } | null;
  readonly paymentFailedAt: number | null;
}

/** A refusal the caller should see (status and message), as opposed to a failure. */
export class Refusal extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Errors cross RPC as values: class identity doesn't survive it. */
export type Result<T> =
  | { ok: true; value: T }
  | { ok: false; status: number; error: string };
