// Stripe's webhook, POST /billing/webhook on the apex (routes.ts PUBLIC_ROUTES), ported from
// gateway's billing-service.ts. The signature is checked before anything reads the body; the
// event then points at its account by the id githost put in its metadata (or Checkout's
// client_reference_id), and that Account checks the customer against the one it recorded, records
// the event and queues it (POST /billing/stripe, 1). 404 unless Stripe is configured.
import { HttpError } from "@githost/lib/http-error";
import * as AccountOps from "../account/account-ops.ts";
import type { Env } from "../cloudflare.ts";
import * as PlanClient from "../plan/plan-client.ts";
import type * as Plan from "../plan/plan.ts";
import { signService } from "../sign.ts";
import * as Billing from "./billing.ts";
import * as BillingSignature from "./billing-signature.ts";
import * as BillingStripe from "./billing-stripe.ts";

/** Stripe's events are tens of kilobytes; anything far larger isn't one. */
const MAX_EVENT_BYTES = 1 << 20;

/** The events githost applies (docs/selfhost/deploy.md lists them). Others get 200 and are ignored. */
const STRIPE_EVENTS: ReadonlySet<string> = new Set([
  "checkout.session.completed",
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "customer.subscription.paused",
  "customer.subscription.resumed",
  "invoice.paid",
  "invoice.payment_failed",
]);

/** The webhook's answer: Stripe reads the status; the body is for the operator's dashboard. */
type WebhookAnswer = { readonly received: true } & Plan.BillingAcceptance;

const record = (v: unknown): Record<string, unknown> | undefined =>
  BillingStripe.isRecord(v) ? v : undefined;

const str = (v: unknown): string | null =>
  typeof v === "string" && v !== "" ? v : null;

/**
 * Where an event points: its account's id (githost's own metadata, or Checkout's
 * client_reference_id), the customer on its object, and the subscription to re-read. Metadata is
 * only a pointer: the account checks the customer against the one it recorded.
 */
function pointerOf(
  event: Record<string, unknown>,
): { accountId: number; pointer: Plan.BillingEventPointer } | undefined {
  const id = str(event["id"]);
  const type = str(event["type"]);
  const object = record(record(event["data"])?.["object"]);
  if (id === null || type === null || object === undefined) return undefined;
  let meta: Record<string, unknown> | undefined;
  let account: string | null = null;
  let subscription: string | null = null;
  if (type === "checkout.session.completed") {
    if (object["mode"] !== "subscription") return undefined;
    meta = record(object["metadata"]);
    account = str(object["client_reference_id"]);
    subscription = BillingStripe.idOf(object["subscription"]);
  } else if (type.startsWith("customer.subscription.")) {
    meta = record(object["metadata"]);
    subscription = str(object["id"]);
  } else if (type.startsWith("invoice.")) {
    // API 2025-03-31 on: the subscription and its metadata are under parent.subscription_details.
    const details = record(record(object["parent"])?.["subscription_details"]);
    meta = record(details?.["metadata"]);
    subscription = BillingStripe.idOf(details?.["subscription"]);
  }
  account ??= str(meta?.[Billing.META_ACCOUNT_ID]);
  const accountId = Number(account);
  if (account === null || !Number.isSafeInteger(accountId) || accountId <= 0)
    return undefined;
  return {
    accountId,
    pointer: {
      id,
      type,
      customer: BillingStripe.idOf(object["customer"]),
      subscription,
    },
  };
}

function answer(body: WebhookAnswer): Response {
  return AccountOps.json(body);
}

/** POST /billing/webhook. */
async function webhook(
  env: Env,
  request: Request,
  rid: string,
): Promise<Response> {
  const cfg = BillingStripe.stripeConfig(env);
  if (cfg === undefined)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not Found",
    });
  const tooLarge = new HttpError({
    status: 413,
    type: "too-large",
    message: "Not a Stripe event: too large",
  });
  if (Number(request.headers.get("Content-Length") ?? "0") > MAX_EVENT_BYTES)
    throw tooLarge;
  // The raw body, exactly as signed: verified before anything reads it.
  const payload = await request.text();
  if (payload.length > MAX_EVENT_BYTES) throw tooLarge;
  const signature = await BillingSignature.verify(
    cfg.webhookSecret,
    request.headers.get("Stripe-Signature"),
    payload,
    Math.floor(Date.now() / 1000),
  );
  if (!signature.ok)
    throw new HttpError({
      status: 400,
      type: "bad-signature",
      message: "Bad signature: " + signature.reason,
    });
  let event: Record<string, unknown> | undefined;
  try {
    event = record(JSON.parse(payload));
  } catch {
    event = undefined;
  }
  if (event === undefined)
    throw new HttpError({
      status: 400,
      type: "invalid",
      message: "Not a Stripe event",
    });
  const type = str(event["type"]) ?? "";
  if (!STRIPE_EVENTS.has(type))
    return answer({
      received: true,
      outcome: "ignored",
      reason: "githost doesn't use " + type,
    });
  const pointed = pointerOf(event);
  // Not githost's (another product on the same Stripe account, or a one-off payment).
  if (pointed === undefined)
    return answer({
      received: true,
      outcome: "ignored",
      reason: "no githost account on the event",
    });
  const token = await signService({
    keys: env.SERVICE_KEYS,
    purpose: "stripe",
    aud: ["auth"],
    acting: { for: pointed.accountId },
    rid,
  });
  try {
    const accepted = await PlanClient.acceptStripeEvent(
      { AccountDomain: env.AccountDomain, token },
      { accountId: pointed.accountId },
      pointed.pointer,
    );
    return answer({ received: true, ...accepted });
  } catch (error) {
    // No such account (deleted, or never this instance's): retrying won't change that.
    if (error instanceof HttpError && error.status === 404)
      return answer({
        received: true,
        outcome: "ignored",
        reason: "no such account",
      });
    throw error;
  }
}

export { STRIPE_EVENTS, pointerOf, webhook };
