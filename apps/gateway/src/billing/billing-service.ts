// Billing's routes in the gateway (docs/api/billing.md "Billing"), all under /api/billing/, all 404
// unless Stripe is configured (billing-stripe.ts stripeConfig):
//
//   POST /api/billing/webhook                    Stripe's events (signed; no githost credential)
//   GET  /api/billing/accounts/:login            the billing page's state
//   POST /api/billing/accounts/:login/checkout   {plan} → {url}: a Stripe Checkout Session
//   POST /api/billing/accounts/:login/portal     → {url}: a Stripe customer portal session
//
// Subrequests, fixed: the webhook makes one (the account's DO, which queues the event; its alarm
// later re-reads the subscription from Stripe, one call per event);
// the account routes make one for a person's own account, two for an org (its owner view, then
// the same DO's billing call). Stripe calls happen in the account's DO, never in a loop.
import { type Env, json, publicOrigin, accountStubByLogin } from "../env";
import { authenticate } from "../auth/authorize";
import { body, csrf, fail, HttpError, str } from "../api/http";
import { validLogin } from "../accounts/names";
import type * as Billing from "./billing";
import { META_ACCOUNT, META_ACCOUNT_ID } from "./billing";
import * as BillingStripe from "./billing-stripe";
import * as BillingSignature from "./billing-signature";

/** Stripe's events are tens of kilobytes; anything far larger isn't one. */
const MAX_EVENT_BYTES = 1 << 20;

/** The events githost applies (docs/selfhost/deploy.md lists them for the endpoint). Others get 200 and are ignored. */
export const STRIPE_EVENTS = [
  "checkout.session.completed",
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "customer.subscription.paused",
  "customer.subscription.resumed",
  "invoice.paid",
  "invoice.payment_failed",
] as const;

export async function billingRoutes(
  req: Request,
  env: Env,
  url: URL,
): Promise<Response> {
  const cfg = BillingStripe.stripeConfig(env);
  if (cfg === undefined) return json({ error: "not found" }, 404);
  try {
    const parts = url.pathname.split("/").slice(3).map(decodeURIComponent); // after /api/billing/
    if (parts.length === 1 && parts[0] === "webhook" && req.method === "POST")
      return await webhook(req, env, cfg.webhookSecret);
    if (
      parts[0] === "accounts" &&
      parts[1] !== undefined &&
      parts[1] !== "" &&
      parts.length <= 3
    )
      return await account(req, env, url, parts[1], parts[2]);
    return json({ error: "not found" }, 404);
  } catch (e) {
    if (e instanceof HttpError)
      return json({ error: e.message, ...e.extra }, e.status);
    throw e;
  }
}

// ---- the webhook ----

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj =>
  typeof v === "object" && v !== null && !Array.isArray(v);
/** `v` if it's an object (not an array), else undefined. */
const obj = (v: unknown): Obj | undefined => (isObj(v) ? v : undefined);
/** `v` if it's a string other than "", else undefined. */
const s = (v: unknown): string | undefined =>
  typeof v === "string" && v !== "" ? v : undefined;

/**
 * Where an event points: the account (from githost's own metadata, or Checkout's
 * client_reference_id), the customer on its object, and the subscription to re-read. Metadata is
 * only a pointer: the account checks the customer against the one it recorded (decision 8).
 */
export function pointerOf(
  event: Obj,
): { login: string; ev: Billing.EventPointer } | undefined {
  const id = s(event.id);
  const type = s(event.type);
  const o = obj(obj(event.data)?.object);
  if (id === undefined || type === undefined || o === undefined)
    return undefined;
  let meta: Obj | undefined;
  let login: string | undefined;
  // EventPointer's own form (it's queued as JSON): null when the event names none.
  let subscription: string | null = null;
  if (type === "checkout.session.completed") {
    if (o.mode !== "subscription") return undefined;
    meta = obj(o.metadata);
    login = s(o.client_reference_id) ?? s(meta?.[META_ACCOUNT]);
    subscription = BillingStripe.idOf(
      o.subscription as string | { id: string } | null,
    );
  } else if (type.startsWith("customer.subscription.")) {
    meta = obj(o.metadata);
    subscription = s(o.id) ?? null;
  } else if (type.startsWith("invoice.")) {
    // API 2025-03-31 on: the subscription and its metadata are under parent.subscription_details.
    const d = obj(obj(o.parent)?.subscription_details);
    meta = obj(d?.metadata);
    subscription = BillingStripe.idOf(
      d?.subscription as string | { id: string } | null,
    );
  }
  login ??= s(meta?.[META_ACCOUNT]);
  if (login === undefined || !validLogin(login)) return undefined;
  return {
    login,
    ev: {
      id,
      type,
      customer: BillingStripe.idOf(
        o.customer as string | { id: string } | null,
      ),
      subscription,
      accountId: s(meta?.[META_ACCOUNT_ID]) ?? null,
    },
  };
}

async function webhook(
  req: Request,
  env: Env,
  secret: string,
): Promise<Response> {
  if (Number(req.headers.get("content-length") ?? 0) > MAX_EVENT_BYTES)
    return json({ error: "too large" }, 413);
  // The raw body, exactly as signed: verified before anything reads it.
  const payload = await req.text();
  if (payload.length > MAX_EVENT_BYTES)
    return json({ error: "too large" }, 413);
  const sig = await BillingSignature.verify(
    secret,
    req.headers.get("stripe-signature"),
    payload,
    Math.floor(Date.now() / 1000),
  );
  if (!sig.ok) return json({ error: `bad signature: ${sig.reason}` }, 400);
  let event: Obj | undefined;
  try {
    event = obj(JSON.parse(payload));
  } catch {
    event = undefined;
  }
  if (event === undefined) return json({ error: "not a Stripe event" }, 400);
  const type = s(event.type) ?? "";
  if (!(STRIPE_EVENTS as readonly string[]).includes(type))
    return json({
      received: true,
      outcome: "ignored",
      reason: `githost doesn't use ${type}`,
    });
  const p = pointerOf(event);
  // Not githost's (another product on the same Stripe account, or a one-off payment): nothing to do.
  if (p === undefined)
    return json({
      received: true,
      outcome: "ignored",
      reason: "no githost account on the event",
    });
  // One call: the account checks, records and queues it, and answers at once; its alarm applies it.
  const r = await accountStubByLogin(env, p.login).acceptStripeEvent(p.ev);
  if (r.ok) return json({ received: true, ...r.value });
  // No such account (deleted, or never this instance's): retrying won't change that.
  return json({ received: true, outcome: "ignored", reason: r.error });
}

// ---- an account's billing ----

async function account(
  req: Request,
  env: Env,
  url: URL,
  login: string,
  action: string | undefined,
): Promise<Response> {
  const auth = await authenticate(env, req);
  if (auth.badCredentials || auth.account === null)
    fail(401, "authentication required");
  csrf(req, url, auth);
  const me = auth.account!;
  // Paying is a person's act, with a session or a full-access token; never an agent's, nor a
  // fine-grained token's.
  if (me.type !== "User" || auth.subject.token !== null)
    fail(
      403,
      "billing is for people signed in (or with a full-access token), not agents or scoped tokens",
    );
  const self = me.login.toLowerCase() === login.toLowerCase();
  let isOrg = false;
  if (!self) {
    const view = await accountStubByLogin(env, login).ownerView(me.login);
    if (
      view === null ||
      view.type !== "Organization" ||
      view.membership?.role !== "owner"
    )
      fail(404, "not found");
    isOrg = true;
  }
  const stub = accountStubByLogin(env, login);
  const origin = publicOrigin(env, url);
  // The billing box's page: a person's Billing settings, or the org's settings.
  const page = `${origin}${isOrg ? `/orgs/${encodeURIComponent(login)}/settings` : "/settings/billing"}`;

  if (action === undefined && req.method === "GET") {
    const v = await stub.billingView();
    return v !== null ? json(v) : fail(404, "not found");
  }
  if (action === "checkout" && req.method === "POST") {
    const v = await body(req);
    const plan = str(v.plan, "plan", 100);
    const r = await stub.billingCheckout({
      plan,
      successUrl: `${page}?checkout=done`,
      cancelUrl: `${page}?checkout=canceled`,
    });
    return r.ok ? json(r.value, 201) : json({ error: r.error }, r.status);
  }
  if (action === "portal" && req.method === "POST") {
    const r = await stub.billingPortal(page);
    return r.ok ? json(r.value, 201) : json({ error: r.error }, r.status);
  }
  return fail(404, "not found");
}
