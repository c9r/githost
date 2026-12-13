// Billing in the web UI (docs/api/billing.md "Billing"): the billing box's two forms, and what Stripe's
// return to the page says. Shown only where the host has billing (Me.billing), and only to the
// account's person or its org's owners: the API refuses everyone else.
import type { Api } from "./api";
import { formText } from "./form";

/** The form actions BillingBox posts: `billing-checkout` (with `plan`) and `billing-portal`. */
export const BILLING_ACTIONS = ["billing-checkout", "billing-portal"] as const;

export const isBillingAction = (
  a: string,
): a is (typeof BILLING_ACTIONS)[number] =>
  (BILLING_ACTIONS as readonly string[]).includes(a);

/** A Stripe URL to send the person to (Checkout or the customer portal). Throws ApiError on refusal. */
export async function billingRedirect(
  api: Api,
  login: string,
  action: (typeof BILLING_ACTIONS)[number],
  form: FormData,
): Promise<string> {
  if (action === "billing-portal") return (await api.billing.portal(login)).url;
  return (await api.billing.checkout(login, formText(form, "plan"))).url;
}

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

/** Subscription statuses that keep the paid plan (the gateway's rule, src/billing/billing.ts). */
export const ENTITLED = new Set(["active", "trialing", "past_due"]);
