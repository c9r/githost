// The plans the public front page shows (src/plans/plans-public.ts): only when PLANS is set, in the
// operator's order, with Stripe ids left out.
import { describe, expect, it } from "vitest";
import { publicPlans } from "../src/plans/plans-public";

const PLANS = {
  default: "free",
  plans: {
    free: { label: "Free", limits: { ciMinutes: 500, storage: 1_000_000_000 } },
    paid: {
      label: "Paid",
      price: "$10 a month",
      description: "For teams",
      stripePrice: "price_123",
      limits: { ciMinutes: 3000, storage: 25_000_000_000 },
    },
    team: { label: "Team", stripePrice: "price_456", limits: {} },
  },
};

describe("publicPlans", () => {
  it("is null without PLANS, so an instance without plans shows no pricing", () => {
    expect(publicPlans({})).toBeNull();
  });

  it("lists the plans in order, with prices and limits, and never a Stripe id", () => {
    const out = publicPlans({ PLANS: JSON.stringify(PLANS) })!;
    expect(out.map((p) => p.id)).toEqual(["free", "paid", "team"]);
    expect(out[0]).toEqual({
      id: "free",
      label: "Free",
      price: "Free",
      description: null,
      limits: { ciMinutes: 500, storage: 1_000_000_000 },
    });
    expect(out[1]).toMatchObject({
      price: "$10 a month",
      description: "For teams",
    });
    // Something to buy but no price written: no figure rather than a wrong "Free".
    expect(out[2]).toMatchObject({ price: null, limits: {} });
    expect(JSON.stringify(out)).not.toContain("price_");
  });

  it("leaves out an unlisted plan: the operator's own, set only by an administrator", () => {
    const out = publicPlans({
      PLANS: JSON.stringify({
        ...PLANS,
        plans: { ...PLANS.plans, dogfood: { label: "Dogfood", listed: false } },
      }),
    })!;
    expect(out.map((p) => p.id)).toEqual(["free", "paid", "team"]);
  });
});
