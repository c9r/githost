// The billing aspect's ops, inside the payer's Account. Ported from gateway's billing-ops.ts with
// behavior kept.
//
// Order and repetition: Stripe delivers events at least once and in no particular order, and its
// `created` is in whole seconds. So an event is only a pointer. POST /billing/stripe accepts it
// (checks it, records its id, queues it) and answers at once; the actor queue applies it later,
// one at a time, by re-reading the subscription from Stripe and applying its current state. A
// repeat of an id already accepted is answered without queueing; a late, older event re-reads the
// same current state and changes nothing.
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { HttpError } from "@githost/lib/http-error";
import * as TenantClient from "@githost/repo/tenant";
import * as AccountOps from "../account/account-ops.ts";
import type * as Account from "../account/account.ts";
import * as NoticeOps from "../notice/notice-ops.ts";
import * as PlanConfig from "../plan/plan-config.ts";
import * as PlanOps from "../plan/plan-ops.ts";
import * as PlanSql from "../plan/plan-sql.ts";
import type * as Plan from "../plan/plan.ts";
import { signService } from "../sign.ts";
import * as Billing from "./billing.ts";
import * as BillingSql from "./billing-sql.ts";
import * as BillingStripe from "./billing-stripe.ts";

/** Accepted event ids are kept this long: well past Stripe's three days of retries. */
const EVENT_KEEP_MS = 30 * 24 * 3600 * 1000;

const NOT_FOUND = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "Not Found" });

const refusal = (status: number, message: string): HttpError =>
  new HttpError({ status, type: "billing", message });

/** Billing's configuration: 404 when Stripe isn't configured, as if billing didn't exist. */
function requireStripe(context: Account.Context): BillingStripe.StripeConfig {
  const cfg = BillingStripe.stripeConfig(context.env);
  if (cfg === undefined) throw NOT_FOUND();
  return cfg;
}

/**
 * Paying is a person's act, with a session or a full-access token, never an agent's or a
 * fine-grained token's: the person themself, or an owner of the organization (its Tenant says, 1).
 * 404 to anyone else, as if the account had no billing.
 */
async function requireBiller(access: Account.ContextAccess): Promise<void> {
  const { context } = access;
  const { entity } = context;
  const principal = AccountOps.principalOf(access);
  if (
    principal === undefined ||
    principal.kind !== "user" ||
    principal.token !== null ||
    entity.type === "Bot"
  )
    throw NOT_FOUND();
  if (entity.type === "User") {
    if (principal.id !== entity.accountId) throw NOT_FOUND();
    return;
  }
  const token = await signService({
    keys: context.env.SERVICE_KEYS,
    purpose: "members",
    aud: ["repo"],
    acting: { for: principal.id },
    rid: access.rid,
  });
  const which = await TenantClient.membersWhich(
    { TenantDomain: context.env.TenantDomain, token },
    { tenantId: entity.accountId },
    { ids: [principal.id] },
  );
  if (!which.owners.includes(principal.id)) throw NOT_FOUND();
}

/** POST /billing/checkout's body. */
function parseCheckout(body: unknown): Plan.BillingCheckoutBody {
  if (!AccountOps.isRecord(body))
    throw refusal(422, "The body must be an object");
  const { plan, successUrl, cancelUrl } = body;
  if (typeof plan !== "string" || plan === "" || plan.length > 100)
    throw refusal(422, "plan: a plan's name");
  if (!isHttpUrl(successUrl) || !isHttpUrl(cancelUrl))
    throw refusal(422, "successUrl and cancelUrl: http(s) URLs");
  return { plan, successUrl, cancelUrl };
}

/** POST /billing/portal's body. */
function parsePortal(body: unknown): Plan.BillingPortalBody {
  const returnUrl = AccountOps.isRecord(body) ? body["returnUrl"] : undefined;
  if (!isHttpUrl(returnUrl)) throw refusal(422, "returnUrl: an http(s) URL");
  return { returnUrl };
}

function isHttpUrl(v: unknown): v is string {
  if (typeof v !== "string" || v.length > 2000) return false;
  try {
    const url = new URL(v);
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
}

/**
 * A Checkout Session for `plan` (subscription mode, the plan's price). The customer is created the
 * first time and recorded before any session exists, so every event can be checked against it.
 * At most two Stripe calls, and whichMembers for an organization.
 */
async function startCheckout(
  access: Account.ContextAccess,
  body: Plan.BillingCheckoutBody,
): Promise<Plan.BillingRedirect> {
  const { context } = access;
  const cfg = requireStripe(context);
  await requireBiller(access);
  const { sql, entity } = context;
  const price = cfg.plans.plans.get(body.plan)?.stripePrice ?? "";
  if (price === "")
    throw refusal(
      422,
      "plan " + body.plan + " can't be bought here (it has no Stripe price)",
    );
  if (BillingSql.selectEntitled(sql, entity.accountId) !== undefined)
    throw refusal(
      409,
      "this account already has a subscription: change or cancel it in the billing portal",
    );
  const meta = {
    [Billing.META_ACCOUNT]: entity.login,
    [Billing.META_ACCOUNT_ID]: String(entity.accountId),
  };
  let billing = BillingSql.selectBilling(sql, entity.accountId);
  if (billing === undefined) {
    // The idempotency key gives a concurrent first checkout the same customer, not a second one;
    // the insert keeps whichever was recorded first.
    const customer = await BillingStripe.stripe(
      cfg,
      "POST",
      "/v1/customers",
      { name: entity.name !== "" ? entity.name : entity.login, metadata: meta },
      "githost-customer-" + String(entity.accountId),
    );
    const id = BillingStripe.text(customer, "id");
    if (id === null)
      throw new BillingStripe.StripeError(502, "Stripe's customer has no id");
    billing = BillingSql.insertBilling(sql, entity.accountId, id, Date.now());
  }
  const session = await BillingStripe.stripe(
    cfg,
    "POST",
    "/v1/checkout/sessions",
    {
      mode: "subscription",
      customer: billing.customerId,
      client_reference_id: String(entity.accountId),
      line_items: [{ price, quantity: 1 }],
      metadata: meta,
      subscription_data: { metadata: meta },
      success_url: body.successUrl,
      cancel_url: body.cancelUrl,
    },
    null,
  );
  const url = BillingStripe.text(session, "url");
  if (url === null)
    throw new BillingStripe.StripeError(
      502,
      "Stripe returned a Checkout Session without a URL",
    );
  return { url };
}

/** A customer portal session for the recorded customer: one Stripe call. */
async function startPortal(
  access: Account.ContextAccess,
  body: Plan.BillingPortalBody,
): Promise<Plan.BillingRedirect> {
  const { context } = access;
  const cfg = requireStripe(context);
  await requireBiller(access);
  const billing = BillingSql.selectBilling(
    context.sql,
    context.entity.accountId,
  );
  if (billing === undefined)
    throw refusal(409, "this account has no billing record yet: upgrade first");
  const session = await BillingStripe.stripe(
    cfg,
    "POST",
    "/v1/billing_portal/sessions",
    {
      customer: billing.customerId,
      return_url: body.returnUrl,
      configuration: cfg.portalConfiguration,
    },
    null,
  );
  const url = BillingStripe.text(session, "url");
  if (url === null)
    throw new BillingStripe.StripeError(
      502,
      "Stripe returned a portal session without a URL",
    );
  return { url };
}

/** POST /billing/stripe's body: the pointer auth's webhook read from a verified event. */
function parsePointer(body: unknown): Plan.BillingEventPointer {
  if (!AccountOps.isRecord(body))
    throw refusal(422, "The body must be an object");
  const { id, type, customer, subscription } = body;
  if (typeof id !== "string" || id === "" || typeof type !== "string")
    throw refusal(422, "id and type: the event's");
  const optional = (v: unknown): string | null =>
    typeof v === "string" && v !== "" ? v : null;
  return {
    id,
    type,
    customer: optional(customer),
    subscription: optional(subscription),
  };
}

/**
 * Accept one verified event (auth's webhook, `stripe`): synchronous SQL only, so it answers fast.
 * The customer the account recorded is the authority; refusals are recorded too, so a repeat is a
 * duplicate.
 */
function acceptEvent(
  context: Account.Context,
  ev: Plan.BillingEventPointer,
): Plan.BillingAcceptance {
  requireStripe(context);
  const { sql, entity } = context;
  const now = Date.now();
  if (BillingSql.selectEvent(sql, entity.accountId, ev.id) !== undefined)
    return { outcome: "duplicate" };
  const record = (outcome: string): void => {
    BillingSql.insertEvent(sql, {
      accountId: entity.accountId,
      eventId: ev.id,
      type: ev.type,
      outcome,
      receivedAt: now,
    });
  };
  const billing = BillingSql.selectBilling(sql, entity.accountId);
  const refuse = (reason: string): Plan.BillingAcceptance => {
    record("refused: " + reason);
    console.warn(
      "stripe " +
        ev.type +
        " " +
        ev.id +
        " for " +
        entity.login +
        ": refused: " +
        reason,
    );
    return { outcome: "refused", reason };
  };
  if (billing === undefined)
    return refuse("this account recorded no Stripe customer");
  if (ev.customer !== billing.customerId)
    return refuse("the event's customer isn't this account's");
  if (ev.type === "invoice.payment_failed")
    BillingSql.updatePaymentFailed(sql, entity.accountId, now);
  if (ev.type === "invoice.paid")
    BillingSql.updatePaymentFailed(sql, entity.accountId, null);
  BillingSql.pruneEvents(sql, entity.accountId, now - EVENT_KEEP_MS);
  if (ev.subscription === null) {
    record("applied");
    return { outcome: "ignored", reason: "no subscription on the event" };
  }
  record("queued");
  QueueSql.enqueue(
    sql,
    { type: "billing/stripe", event: ev },
    { priority: Queue.PRIORITY_FOREGROUND },
  );
  return { outcome: "queued" };
}

/**
 * Apply a queued event (the actor queue, never two at once): re-read the subscription, check it's
 * the account's, record its state, and set the plan it entitles, delivered to the Tenant. Throws
 * StripeError when Stripe can't be read, and the queue retries. Two calls: Stripe, the Tenant.
 */
async function applyEvent(
  context: Account.Context,
  ev: Plan.BillingEventPointer,
): Promise<void> {
  const cfg = BillingStripe.stripeConfig(context.env);
  // Billing switched off since the event was queued: nothing to apply.
  if (cfg === undefined) return;
  const { sql, entity } = context;
  const billing = BillingSql.selectBilling(sql, entity.accountId);
  const refuse = (reason: string): void => {
    BillingSql.updateEvent(sql, entity.accountId, ev.id, "refused: " + reason);
    console.warn(
      "stripe " +
        ev.type +
        " " +
        ev.id +
        " for " +
        entity.login +
        ": refused: " +
        reason,
    );
  };
  if (billing === undefined || ev.subscription === null)
    return refuse("nothing to apply");
  const sub = await BillingStripe.getSubscription(cfg, ev.subscription);
  if (sub.customer !== billing.customerId)
    return refuse("the subscription's customer isn't this account's");
  // Metadata naming another account refuses; none names nobody.
  const owner = sub.metadata[Billing.META_ACCOUNT_ID];
  if (
    typeof owner === "string" &&
    owner !== "" &&
    owner !== String(entity.accountId)
  )
    return refuse("the subscription names another account");
  const now = Date.now();
  BillingSql.upsertSubscription(sql, {
    accountId: entity.accountId,
    subscriptionId: sub.id,
    status: sub.status,
    priceId: sub.priceId,
    cancelAtPeriodEnd: sub.cancelAtPeriodEnd ? 1 : 0,
    currentPeriodEnd: sub.currentPeriodEnd,
    created: sub.created,
    updatedAt: now,
  });
  BillingSql.updateEvent(sql, entity.accountId, ev.id, "applied");
  const before = PlanOps.currentPlan(
    cfg.plans,
    PlanSql.selectAssignment(sql, entity.accountId),
  ).name;
  const plan = entitledPlan(context, cfg);
  // The people who pay hear it where they look: a failed payment while Stripe retries, and a
  // lapse that took the plan away.
  const label = (name: string): string =>
    cfg.plans.plans.get(name)?.label ?? name;
  const key = "billing:" + ev.id;
  if (
    ev.type === "invoice.payment_failed" &&
    Billing.ENTITLED_STATUSES.includes(sub.status)
  )
    NoticeOps.record(
      context,
      key,
      "A payment for " +
        label(plan) +
        " failed. Stripe tries the card again over the next few days; update it under Billing to keep the plan.",
      null,
      now,
    );
  else if (plan !== before && plan === cfg.plans.default)
    NoticeOps.record(
      context,
      key,
      "The subscription to " +
        label(before) +
        " has ended (" +
        sub.status.replace(/_/g, " ") +
        "), so the account is on " +
        label(plan) +
        ". Nothing was deleted.",
      null,
      now,
    );
  // The plan follows, its limits delivered (queued when the Tenant is away).
  await PlanOps.assignPlan(
    context,
    {
      plan,
      source: "stripe",
      reason:
        ev.type + " " + ev.id + ": subscription " + sub.id + " " + sub.status,
      at: now,
    },
    crypto.randomUUID(),
  );
}

/**
 * The plan the subscriptions entitle the payer to: the newest entitled subscription's plan, by
 * its price; the default plan when none is entitled (or its price is no configured plan's).
 * Nothing is deleted on the way down: the Tenant makes what's over a limit wait.
 */
function entitledPlan(
  context: Account.Context,
  cfg: BillingStripe.StripeConfig,
): string {
  const row = BillingSql.selectEntitled(context.sql, context.entity.accountId);
  const byPrice =
    row !== undefined && row.priceId !== null
      ? PlanConfig.planByPrice(cfg.plans, row.priceId)
      : undefined;
  if (row !== undefined && byPrice === undefined)
    console.warn(
      "stripe: subscription " +
        row.subscriptionId +
        "'s price " +
        String(row.priceId) +
        " is no configured plan's; the default plan applies",
    );
  return byPrice ?? cfg.plans.default;
}

/** GET /billing: what the billing page shows. */
async function view(access: Account.ContextAccess): Promise<Plan.BillingView> {
  const { context } = access;
  const cfg = requireStripe(context);
  await requireBiller(access);
  const { sql, entity } = context;
  const billing = BillingSql.selectBilling(sql, entity.accountId);
  const shown = BillingSql.selectShown(sql, entity.accountId);
  const { name: plan } = PlanOps.currentPlan(
    cfg.plans,
    PlanSql.selectAssignment(sql, entity.accountId),
  );
  const plans: Plan.BillingView["plans"][number][] = [];
  // An unlisted plan shows only to the account that has it.
  for (const [name, p] of cfg.plans.plans)
    if (p.listed || name === plan)
      plans.push({
        name,
        label: p.label,
        price: p.price,
        description: p.description,
        purchasable: (p.stripePrice ?? "") !== "",
      });
  return {
    plan,
    plans,
    hasCustomer: billing !== undefined,
    subscription:
      shown === undefined
        ? null
        : {
            status: shown.status,
            plan:
              shown.priceId === null
                ? null
                : (PlanConfig.planByPrice(cfg.plans, shown.priceId) ?? null),
            cancelAtPeriodEnd: shown.cancelAtPeriodEnd !== 0,
            currentPeriodEnd: shown.currentPeriodEnd,
          },
    paymentFailedAt: billing?.paymentFailedAt ?? null,
  };
}

export {
  acceptEvent,
  applyEvent,
  entitledPlan,
  parseCheckout,
  parsePointer,
  parsePortal,
  startCheckout,
  startPortal,
  view,
};
