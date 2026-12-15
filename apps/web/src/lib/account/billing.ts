// Plans and billing on auth's plan client, with the viewer's seal: an account's plan and this
// month's usage, its subscription, and the Stripe Checkout or portal to send the browser to (the
// gateway's /user/plan, /orgs/:org/plan and billing routes). Whether the host has plans or
// billing at all is the sign-in info's (plans null: none; billing false: none), which the
// request reads once. auth decides who may read what: an account's own person, an agent's
// person owner (an agent reads its owner's plan), an organization's owners; others get a 404.
//
// Bounds, in subrequests: switches 1, shared with the header (signInInfo); planOf 1 (auth's plan
// usage), or 2 for an agent (then the directory's name for its owner); billingOf 1;
// billingRedirect 1, or 2 when a checkout turns into the portal.

import * as PlanClient from "@githost/auth/plan-client";
import type * as Plan from "@githost/auth/plan";
import { accountsByIds } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import type { BillingView } from "../api";
import type { BILLING_ACTIONS, PlanJson } from "../billing";
import { formText } from "../form";
import type { Services } from "../services/request";

/** Whether this host has plans, and billing; off when auth can't say. */
export async function switches(
  s: Services,
): Promise<{ plans: boolean; billing: boolean }> {
  try {
    const info = await s.signInInfo();
    return { plans: info.plans !== null, billing: info.billing };
  } catch (e) {
    if (e instanceof HttpError && e.status < 500)
      return { plans: false, billing: false };
    throw e;
  }
}

const accountAccess = async (s: Services, on: string | null) => ({
  AccountDomain: (await s.env()).AccountDomain,
  token: on ?? undefined,
});

const iso = (ms: number): string => new Date(ms).toISOString();

/**
 * `accountId`'s plan and this month's usage, as PlanUsage shows it; null when auth refuses.
 * `payer` is whose plan it is, by login, when the caller knows it (an org's page, a person's
 * own); an agent reads its owner's, named through the directory.
 */
export async function planOf(
  s: Services,
  accountId: number,
  payer: string | null,
): Promise<PlanJson | null> {
  let u: Plan.Usage;
  try {
    u = await s.withSeal(async (on) => {
      s.budget.spend("auth plan usage");
      return PlanClient.getPlanUsage(await accountAccess(s, on), { accountId });
    });
  } catch (e) {
    if (e instanceof HttpError && (e.status === 403 || e.status === 404))
      return null;
    throw e;
  }
  let account = payer;
  if (account === null || u.accountId !== accountId) {
    s.budget.spend("directory accounts by id");
    const found = await accountsByIds(await s.directory(), [u.accountId]);
    account = found.get(u.accountId)?.login ?? "";
  }
  return {
    account,
    plan: u.plan,
    period: {
      name: u.period,
      start: iso(u.periodStart),
      end: iso(u.periodEnd),
    },
    ci_minutes: {
      used: u.ciMinutes.used,
      included: u.ciMinutes.included,
      refused_at: u.ciMinutes.refusedAt,
    },
    storage: {
      used_bytes: u.storage.bytes,
      included_bytes: u.storage.included,
      refused_at_bytes: u.storage.refusedAt,
    },
    repositories: u.repositories,
    agents: u.agents,
    warnings: u.warnings.map((w) => ({
      code: w.code,
      level: w.level,
      message: w.message,
    })),
  };
}

/** `accountId`'s subscription and the plans it may buy; null when auth refuses. */
export async function billingOf(
  s: Services,
  accountId: number,
): Promise<BillingView | null> {
  try {
    const b = await s.withSeal(async (on) => {
      s.budget.spend("auth billing");
      return PlanClient.getBilling(await accountAccess(s, on), { accountId });
    });
    return {
      plan: b.plan,
      plans: b.plans.map((p) => ({ ...p })),
      hasCustomer: b.hasCustomer,
      subscription: b.subscription === null ? null : { ...b.subscription },
      paymentFailedAt: b.paymentFailedAt,
    };
  } catch (e) {
    if (e instanceof HttpError && (e.status === 403 || e.status === 404))
      return null;
    throw e;
  }
}

/**
 * Where to send the browser for a billing form: Stripe Checkout for the plan the form names, or
 * the customer portal. Stripe returns to `here` (`?checkout=done|canceled` after a checkout). A
 * checkout for an account that already subscribes goes to the portal instead, where the plan
 * changes; a portal before any checkout is a 409 the page says in words.
 */
export async function billingRedirect(
  s: Services,
  accountId: number,
  action: (typeof BILLING_ACTIONS)[number],
  form: FormData,
  here: string,
): Promise<string> {
  const back = new URL(here, (await s.env()).PUBLIC_ORIGIN);
  const to = (checkout: string): string => {
    const u = new URL(back);
    u.searchParams.set("checkout", checkout);
    return u.href;
  };
  const portal = (): Promise<Plan.BillingRedirect> =>
    s.withSeal(async (on) => {
      s.budget.spend("auth billing portal");
      return PlanClient.openBillingPortal(
        await accountAccess(s, on),
        { accountId },
        { returnUrl: back.href },
      );
    });
  if (action === "billing-portal") return (await portal()).url;
  try {
    return (
      await s.withSeal(async (on) => {
        s.budget.spend("auth billing checkout");
        return PlanClient.startCheckout(
          await accountAccess(s, on),
          { accountId },
          {
            plan: formText(form, "plan"),
            successUrl: to("done"),
            cancelUrl: to("canceled"),
          },
        );
      })
    ).url;
  } catch (e) {
    if (e instanceof HttpError && e.status === 409) return (await portal()).url;
    throw e;
  }
}
