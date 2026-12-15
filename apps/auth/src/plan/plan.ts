// The plan, billing and notice aspects' wire types. The plan's limits ride Account's stream to the
// payer's Tenant (`account/plan`), which admits and counts; Account reads usage back from the
// Tenant for display and billing, and keeps the agents limit itself.

/** A change of plan: billing's (Stripe's events) or an administrator's. */
interface PlanChange {
  readonly plan: string;
  readonly source: "stripe" | "admin";
  readonly reason: string | null;
  /** When the change was decided (ms). */
  readonly at: number;
}

/** The plan set for a payer (PlanAssignment's row); none is the configured default. */
type PlanAssignment = {
  readonly accountId: number;
  readonly plan: string;
  readonly source: "stripe" | "admin";
  readonly reason: string | null;
  readonly changedAt: number;
};

/** PUT /plan's answer: the plan in force, its limits acked by the Tenant. */
interface PlanSet {
  readonly plan: string;
}

/** A warning: usage past 80% or 100% of a plan's number, not yet refused. */
interface PlanWarning {
  readonly code: "storage_warning" | "ci_minutes_warning";
  readonly level: 80 | 100;
  readonly planLabel: string;
  readonly used: number;
  readonly included: number;
  readonly refusedAt: number;
  readonly message: string;
}

/** GET /plan/usage: the plan and this month's usage. */
interface PlanUsage {
  readonly accountId: number;
  readonly plan: {
    readonly name: string;
    readonly label: string;
    readonly description: string | null;
    readonly price: string | null;
  };
  /** "YYYY-MM", UTC. */
  readonly period: string;
  readonly periodStart: number;
  readonly periodEnd: number;
  readonly ciMinutes: {
    readonly used: number;
    readonly included: number | null;
    readonly refusedAt: number | null;
  };
  readonly storage: {
    readonly bytes: number;
    readonly included: number | null;
    readonly refusedAt: number | null;
  };
  readonly repositories: { readonly included: number | null };
  readonly agents: {
    readonly count: number;
    readonly included: number | null;
  };
  readonly warnings: readonly PlanWarning[];
  /** Administrators only: the engine minutes this account's pushes used; null to others. */
  readonly engineMinutes: number | null;
  /** Administrators only: the plan set for this account; null to others or the default. */
  readonly assignment: {
    readonly plan: string;
    readonly source: string | null;
    readonly reason: string | null;
    readonly changedAt: number | null;
  } | null;
}

/** GET /billing: what the billing page shows. */
interface BillingView {
  readonly plan: string;
  readonly plans: readonly {
    readonly name: string;
    readonly label: string;
    readonly price: string | null;
    readonly description: string | null;
    readonly purchasable: boolean;
  }[];
  readonly hasCustomer: boolean;
  readonly subscription: {
    readonly status: string;
    readonly plan: string | null;
    readonly cancelAtPeriodEnd: boolean;
    readonly currentPeriodEnd: number | null;
  } | null;
  readonly paymentFailedAt: number | null;
}

/** POST /billing/checkout. */
interface BillingCheckoutBody {
  readonly plan: string;
  readonly successUrl: string;
  readonly cancelUrl: string;
}

/** POST /billing/portal. */
interface BillingPortalBody {
  readonly returnUrl: string;
}

/** POST /billing/checkout's and /billing/portal's answer: where to send the browser. */
interface BillingRedirect {
  readonly url: string;
}

/**
 * POST /billing/stripe: a verified event, by pointer: enough to find and check it, nothing to
 * trust. The billing actor re-reads the subscription from Stripe.
 */
interface BillingEventPointer {
  readonly id: string;
  readonly type: string;
  /** The customer on the event's object. */
  readonly customer: string | null;
  readonly subscription: string | null;
}

/** POST /billing/stripe's answer. */
type BillingAcceptance =
  | { readonly outcome: "queued" }
  | { readonly outcome: "duplicate" }
  | { readonly outcome: "ignored"; readonly reason: string }
  | { readonly outcome: "refused"; readonly reason: string };

/** GET /notice: the account's current notice; null: none. */
interface NoticeView {
  readonly notice: {
    readonly key: string;
    readonly title: string;
    readonly url: string | null;
    readonly at: number;
  } | null;
}

/** GET /notices: the notices, newest first; `next` is the `before` for the next page. */
interface NoticeList {
  readonly notices: readonly {
    readonly key: string;
    readonly title: string;
    readonly url: string | null;
    readonly at: number;
  }[];
  readonly next: number | null;
}

export type {
  PlanAssignment as Assignment,
  PlanChange as Change,
  PlanSet as Set,
  PlanWarning as Warning,
  PlanUsage as Usage,
  BillingView,
  BillingCheckoutBody,
  BillingPortalBody,
  BillingRedirect,
  BillingEventPointer,
  BillingAcceptance,
  NoticeView,
  NoticeList,
};
