// The plans as a signed-out visitor sees them on the front page (GET /api/instance): label, price,
// description and limits, in the operator's order; never Stripe ids. Null when PLANS isn't set, so
// an instance without plans shows no pricing. No subrequest: PLANS is a var.

import { LIMIT_KEYS, plansOf } from "./plans-config";

export interface PublicPlan {
  readonly id: string;
  readonly label: string;
  /** What the operator wrote, e.g. "$10 a month"; "Free" for a plan with no price and nothing to buy. */
  readonly price: string | null;
  readonly description: string | null;
  readonly limits: Partial<Record<(typeof LIMIT_KEYS)[number], number>>;
}

export function publicPlans(env: object): PublicPlan[] | null {
  const p = plansOf(env);
  if (p === undefined) return null;
  // An unlisted plan is the operator's own: never on the front page.
  return Object.entries(p.plans)
    .filter(([, v]) => v.listed !== false)
    .map(([id, v]) => {
      const limits: Partial<Record<(typeof LIMIT_KEYS)[number], number>> = {};
      for (const k of LIMIT_KEYS)
        if (typeof v.limits[k] === "number") limits[k] = v.limits[k];
      const written = v.price?.trim();
      const price =
        written !== undefined && written !== ""
          ? written
          : v.stripePrice !== undefined && v.stripePrice !== ""
            ? null
            : "Free";
      return {
        id,
        label: v.label,
        price,
        description:
          v.description !== undefined && v.description !== ""
            ? v.description
            : null,
        limits,
      };
    });
}
