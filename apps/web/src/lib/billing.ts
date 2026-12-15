// Billing in the web UI (docs/api/billing.md "Billing"): the billing box's two forms, the plan's
// shape, and what Stripe's return to the page says; the calls are lib/account/billing.ts's. Shown
// only where the host has billing, and only to the account's person or its org's owners: auth
// refuses everyone else.

/** The form actions BillingBox posts: `billing-checkout` (with `plan`) and `billing-portal`. */
export const BILLING_ACTIONS = ["billing-checkout", "billing-portal"] as const;

export const isBillingAction = (
  a: string,
): a is (typeof BILLING_ACTIONS)[number] =>
  (BILLING_ACTIONS as readonly string[]).includes(a);

/** What `?checkout=done|canceled` (Stripe's return) says, as the page's flash. */
export function checkoutNote(
  url: URL,
): { kind: "ok" | "info"; text: string } | null {
  const c = url.searchParams.get("checkout");
  if (c === "done")
    return {
      kind: "ok",
      text: "Thank you. Your plan changes as soon as Stripe confirms the payment, usually within a few seconds; reload to see it.",
    };
  if (c === "canceled")
    return {
      kind: "info",
      text: "Checkout was canceled, and nothing was charged.",
    };
  return null;
}

/** A usage warning past 80% or 100% of what the plan includes. */
export interface PlanWarning {
  code: "storage_warning" | "ci_minutes_warning";
  level: 80 | 100;
  message: string;
}

/** An account's plan and this month's usage, as PlanUsage shows it. */
export interface PlanJson {
  account: string;
  plan: {
    name: string;
    label: string;
    description: string | null;
    price: string | null;
  };
  period: { name: string; start: string; end: string };
  ci_minutes: {
    used: number;
    included: number | null;
    refused_at: number | null;
  };
  storage: {
    used_bytes: number;
    included_bytes: number | null;
    refused_at_bytes: number | null;
  };
  repositories: { included: number | null };
  agents: { count: number; included: number | null };
  warnings: PlanWarning[];
}

/** Subscription statuses that keep the paid plan (the gateway's rule, src/billing/billing.ts). */
export const ENTITLED = new Set(["active", "trialing", "past_due"]);
