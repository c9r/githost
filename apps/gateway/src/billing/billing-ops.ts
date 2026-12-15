// Billing's operations (backend-ops), inside the account's Durable Object.
//
// Order and repetition: Stripe delivers events at least once and in no particular order, and its
// `created` is in whole seconds. So an event is only a pointer. The webhook's call accepts it
// (checks it, records its id, queues it) and returns at once; the actor queue applies it later,
// one at a time, by re-reading the subscription from Stripe and applying that, its current state.
// A repeat of an id already accepted is answered without queueing; a late, older event re-reads
// the same current state and changes nothing.
import { defaultPlan, planByPrice, applyPlan, currentPlan } from "../plans";
import * as QueueSql from "../accounts/queue/queue-sql";
import * as Queue from "../accounts/queue/queue";
import type * as Billing from "./billing";
import type * as BillingActor from "./billing-actor";
import {
  ENTITLED_STATUSES,
  META_ACCOUNT,
  META_ACCOUNT_ID,
  Refusal,
} from "./billing";

const ENTITLED = new Set<string>(ENTITLED_STATUSES);
import * as BillingSql from "./billing-sql";
import * as BillingStripe from "./billing-stripe";

/** Accepted event ids are kept this long: well past Stripe's three days of retries. */
const EVENT_KEEP_MS = 30 * 24 * 3600 * 1000;

/** Account deletion cancels at most this many subscriptions (Checkout allows one at a time). */
const MAX_CANCEL = 5;

// ---- Checkout and the portal ----

/**
 * A Checkout Session for `plan` (subscription mode, the plan's price). The customer is created the
 * first time and recorded before any session exists, so every webhook can be checked against it
 * (decision 8). At most two Stripe calls.
 */
async function startCheckout(
  access: Billing.Access,
  o: Billing.CheckoutStart,
): Promise<{ url: string }> {
  const { sql, account: a, stripe: cfg } = access;
  const price = cfg.plans.plans[o.plan]?.stripePrice;
  if (price === undefined || price === "")
    throw new Refusal(
      422,
      "plan " + o.plan + " can't be bought here (it has no Stripe price)",
    );
  if (BillingSql.selectEntitled(sql, a.id) !== undefined)
    throw new Refusal(
      409,
      "this account already has a subscription: change or cancel it in the billing portal",
    );
  const meta = { [META_ACCOUNT]: a.login, [META_ACCOUNT_ID]: String(a.id) };
  let billing = BillingSql.select(sql, a.id);
  if (billing === undefined) {
    // The idempotency key gives a concurrent first checkout the same customer, not a second one;
    // and the insert keeps whichever was recorded first (the DO interleaves at awaits).
    const c = await BillingStripe.stripe<{ id: string }>(
      cfg,
      "POST",
      "/v1/customers",
      { name: a.name !== "" ? a.name : a.login, metadata: meta },
      "githost-customer-" + a.id,
    );
    billing = BillingSql.insert(sql, { accountId: a.id, customerId: c.id });
  }
  const s = await BillingStripe.stripe<{ id: string; url: string | null }>(
    cfg,
    "POST",
    "/v1/checkout/sessions",
    {
      mode: "subscription",
      customer: billing.customerId,
      client_reference_id: a.login,
      line_items: [{ price, quantity: 1 }],
      metadata: meta,
      subscription_data: { metadata: meta },
      success_url: o.successUrl,
      cancel_url: o.cancelUrl,
    },
  );
  if (s.url === null || s.url === "")
    throw new BillingStripe.StripeError(
      502,
      "Stripe returned a Checkout Session without a URL",
    );
  return { url: s.url };
}

/** A customer portal session for the recorded customer: one Stripe call. */
async function startPortal(
  access: Billing.Access,
  returnUrl: string,
): Promise<{ url: string }> {
  const billing = BillingSql.select(access.sql, access.account.id);
  if (billing === undefined)
    throw new Refusal(
      409,
      "this account has no billing record yet: upgrade first",
    );
  const s = await BillingStripe.stripe<{ url: string }>(
    access.stripe,
    "POST",
    "/v1/billing_portal/sessions",
    {
      customer: billing.customerId,
      return_url: returnUrl,
      configuration: access.stripe.portalConfiguration,
    },
  );
  return { url: s.url };
}

// ---- webhooks: accept now, apply from the queue ----

/**
 * Accept one verified event: synchronous SQL only, so the webhook answers fast. Checks what can be
 * checked from the event (the account id and customer against what the account recorded), records
 * the id, and queues the work. Refusals are recorded too, so a repeat is a duplicate.
 */
function acceptEvent(
  access: Billing.Access,
  ev: Billing.EventPointer,
): Billing.Acceptance {
  const { sql, account: a } = access;
  if (BillingSql.selectEvent(sql, a.id, ev.id) !== undefined)
    return { outcome: "duplicate" };
  const refuse = (reason: string): Billing.Acceptance => {
    BillingSql.insertEvent(sql, {
      accountId: a.id,
      eventId: ev.id,
      type: ev.type,
      outcome: "refused: " + reason,
    });
    console.warn(
      "stripe " +
        ev.type +
        " " +
        ev.id +
        " for " +
        a.login +
        ": refused: " +
        reason,
    );
    return { outcome: "refused", reason };
  };
  // Metadata only points; the customer recorded at Checkout is the authority (decision 8).
  if (ev.accountId !== null && ev.accountId !== String(a.id))
    return refuse("the event names another account id");
  const billing = BillingSql.select(sql, a.id);
  if (billing === undefined)
    return refuse("this account recorded no Stripe customer");
  if (ev.customer !== billing.customerId)
    return refuse("the event's customer isn't this account's");
  let outcome: Billing.Acceptance = { outcome: "queued" };
  access.storage.transactionSync(() => {
    if (ev.type === "invoice.payment_failed")
      BillingSql.update(sql, { accountId: a.id, paymentFailedAt: Date.now() });
    if (ev.type === "invoice.paid")
      BillingSql.update(sql, { accountId: a.id, paymentFailedAt: null });
    if (ev.subscription === null || ev.subscription === "") {
      BillingSql.insertEvent(sql, {
        accountId: a.id,
        eventId: ev.id,
        type: ev.type,
        outcome: "applied",
      });
      outcome = { outcome: "ignored", reason: "no subscription on the event" };
    } else {
      BillingSql.insertEvent(sql, {
        accountId: a.id,
        eventId: ev.id,
        type: ev.type,
        outcome: "queued",
      });
      const message: BillingActor.ApplyEventMessage = {
        type: "billing/apply-event",
        event: ev,
      };
      QueueSql.enqueue(sql, message, { priority: Queue.PRIORITY_FOREGROUND });
    }
    BillingSql.pruneEvents(sql, a.id, Date.now() - EVENT_KEEP_MS);
  });
  return outcome;
}

/**
 * Apply a queued event (the actor queue calls this, never two at once): re-read the subscription,
 * check it is the account's, record its state, and set the plan it entitles. Throws BillingStripe.StripeError
 * when Stripe can't be read; the queue retries.
 */
async function applyEvent(
  access: Billing.Access,
  ev: Billing.EventPointer,
): Promise<{ plan: string; status: string } | { refused: string }> {
  const { sql, account: a } = access;
  const billing = BillingSql.select(sql, a.id);
  const refuse = (reason: string) => {
    BillingSql.updateEvent(sql, a.id, ev.id, "refused: " + reason);
    console.warn(
      "stripe " +
        ev.type +
        " " +
        ev.id +
        " for " +
        a.login +
        ": refused: " +
        reason,
    );
    return { refused: reason };
  };
  if (
    billing === undefined ||
    ev.subscription === null ||
    ev.subscription === ""
  )
    return refuse("nothing to apply");
  const sub = await BillingStripe.stripe<BillingStripe.StripeSubscription>(
    access.stripe,
    "GET",
    "/v1/subscriptions/" + encodeURIComponent(ev.subscription),
  );
  if (BillingStripe.idOf(sub.customer) !== billing.customerId)
    return refuse("the subscription's customer isn't this account's");
  // Metadata without an owner (or an empty one) names nobody; one naming another account refuses.
  const owner = sub.metadata?.[META_ACCOUNT] ?? "";
  if (owner !== "" && owner.toLowerCase() !== a.login.toLowerCase())
    return refuse("the subscription names another account");
  const item = sub.items?.data?.[0];
  const before = currentPlan(access.env, sql, a.login).name;
  let out = { plan: "", status: sub.status };
  access.storage.transactionSync(() => {
    BillingSql.upsertSubscription(sql, {
      accountId: a.id,
      subscriptionId: sub.id,
      status: sub.status,
      priceId: item?.price?.id ?? null,
      cancelAtPeriodEnd: sub.cancel_at_period_end ? 1 : 0,
      currentPeriodEnd: item?.current_period_end ?? null,
      created: sub.created ?? 0,
      updatedAt: Date.now(),
    });
    const plan = entitledPlan(access);
    const r = applyPlan(access.env, sql, a.login, {
      plan,
      source: "stripe",
      reason:
        ev.type + " " + ev.id + ": subscription " + sub.id + " " + sub.status,
      at: Date.now(),
    });
    // The default plan is always configured, so only a misconfigured default lands here.
    if (!r.ok) throw new Error("stripe: plan " + plan + ": " + r.error);
    BillingSql.updateEvent(sql, a.id, ev.id, "applied");
    out = { plan: r.plan, status: sub.status };
  });
  // The people who pay hear about it where they look (the Billing box says it too): a failed
  // payment while Stripe retries, and a lapse that took the plan away.
  const label = (name: string) =>
    access.stripe.plans.plans[name]?.label ?? name;
  if (ev.type === "invoice.payment_failed" && ENTITLED.has(sub.status))
    await access.notice(
      "A payment for " +
        label(out.plan) +
        " failed. Stripe tries the card again over the next few days; update it under Billing to keep the plan.",
      "billing:" + a.login.toLowerCase() + ":" + ev.id,
    );
  else if (out.plan !== before && out.plan === (defaultPlan(access.env) ?? ""))
    await access.notice(
      "The subscription to " +
        label(before) +
        " has ended (" +
        sub.status.replace(/_/g, " ") +
        "), so the account is on " +
        label(out.plan) +
        ". Nothing was deleted.",
      "billing:" + a.login.toLowerCase() + ":" + ev.id,
    );
  return out;
}

/** The queue gave up on an event (Stripe unreadable for too long): say so in its record. */
function failEvent(
  access: Billing.Access,
  ev: Billing.EventPointer,
  reason: string,
): void {
  BillingSql.updateEvent(
    access.sql,
    access.account.id,
    ev.id,
    "failed: " + reason,
  );
  console.error(
    "stripe " +
      ev.type +
      " " +
      ev.id +
      " for " +
      access.account.login +
      ": gave up: " +
      reason,
  );
}

/**
 * The plan the subscriptions entitle the account to: the newest entitled subscription's plan, by
 * its price; the default plan when none is entitled (or its price is no longer a configured
 * plan's). Nothing is deleted on the way down: plans make what's over a limit wait (src/plans).
 */
function entitledPlan(access: Billing.Access): string {
  const row = BillingSql.selectEntitled(access.sql, access.account.id);
  const byPrice =
    row !== undefined && row.priceId !== null && row.priceId !== ""
      ? planByPrice(access.env, row.priceId)
      : null;
  if (row !== undefined && (byPrice === null || byPrice === ""))
    console.warn(
      "stripe: subscription " +
        row.subscriptionId +
        "'s price " +
        row.priceId +
        " is no configured plan's; the default plan applies",
    );
  return byPrice ?? defaultPlan(access.env) ?? "";
}

// ---- account deletion ----

/**
 * Before an account's state is deleted: cancel its subscriptions in Stripe, so nothing goes on
 * billing for an account that's gone (backend-domain "Lifecycle": external resources first). If a
 * cancel fails this throws, and the caller must not delete: the rows still name the subscriptions,
 * so it can try again. At most MAX_CANCEL Stripe calls.
 */
async function cancelForDeletion(
  access: Billing.Access,
): Promise<{ canceled: string[] }> {
  const subs = BillingSql.selectEntitledAll(
    access.sql,
    access.account.id,
    MAX_CANCEL,
  );
  const canceled: string[] = [];
  for (const s of subs) {
    try {
      // Stripe cancels a subscription at once with DELETE /v1/subscriptions/:id.
      await BillingStripe.stripe(
        access.stripe,
        "DELETE",
        "/v1/subscriptions/" + encodeURIComponent(s.subscriptionId),
        {},
        "githost-cancel-" + s.subscriptionId,
      );
    } catch (e) {
      // Already canceled in Stripe: done all the same.
      if (!(e instanceof BillingStripe.StripeError && e.status === 404))
        throw e;
    }
    BillingSql.upsertSubscription(access.sql, {
      ...s,
      status: "canceled",
      updatedAt: Date.now(),
    });
    canceled.push(s.subscriptionId);
  }
  return { canceled };
}

// ---- the billing page ----

function view(access: Billing.Access): Billing.View {
  const { sql, env, account: a, stripe: cfg } = access;
  const b = BillingSql.select(sql, a.id);
  const s = BillingSql.selectShown(sql, a.id);
  const plan = currentPlan(env, sql, a.login).name;
  return {
    plan,
    // An unlisted plan shows only to the account that has it.
    plans: Object.entries(cfg.plans.plans)
      .filter(([name, p]) => p.listed !== false || name === plan)
      .map(([name, p]) => ({
        name,
        label: p.label !== "" ? p.label : name,
        price: p.price ?? null,
        description: p.description ?? null,
        purchasable: p.stripePrice !== undefined && p.stripePrice !== "",
      })),
    hasCustomer: b !== undefined,
    subscription:
      s !== undefined
        ? {
            status: s.status,
            plan:
              s.priceId !== null && s.priceId !== ""
                ? (planByPrice(env, s.priceId) ?? null)
                : null,
            cancelAtPeriodEnd: s.cancelAtPeriodEnd !== 0,
            currentPeriodEnd: s.currentPeriodEnd,
          }
        : null,
    paymentFailedAt: b?.paymentFailedAt ?? null,
  };
}

export {
  startCheckout,
  startPortal,
  acceptEvent,
  applyEvent,
  failEvent,
  entitledPlan,
  cancelForDeletion,
  view,
};
