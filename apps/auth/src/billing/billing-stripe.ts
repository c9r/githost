// Stripe, by fetch, ported from gateway's billing-stripe.ts (docs/selfhost/deploy.md, "Billing with
// Stripe"). No SDK: githost makes four calls (customer, Checkout Session, portal session,
// subscription read) and verifies one signature, so a few dozen lines of form encoding and
// WebCrypto are easier to read, count and test than a client built for Node. Every call is one
// subrequest, made inside the payer's Account, never in a loop.
import type { Env } from "../cloudflare.ts";
import * as PlanConfig from "../plan/plan-config.ts";

/** The API version githost is written against; sent on every call, and the webhook endpoint's. */
const STRIPE_API_VERSION = "2026-11-18.endive";

interface StripeConfig {
  readonly secretKey: string;
  readonly webhookSecret: string;
  /** https://api.stripe.com, or a stand-in (tests) through STRIPE_API_BASE. */
  readonly apiBase: string;
  /** A customer portal configuration (bpc_…), or null: the Stripe account's default. */
  readonly portalConfiguration: string | null;
  readonly plans: PlanConfig.Plans;
}

/**
 * Billing is on only when the operator configured all of it: the two Stripe secrets and plans with
 * at least one Stripe price. Otherwise undefined, and every billing route answers 404.
 */
function stripeConfig(env: Env): StripeConfig | undefined {
  const secretKey = (env.STRIPE_SECRET_KEY ?? "").trim();
  const webhookSecret = (env.STRIPE_WEBHOOK_SECRET ?? "").trim();
  if (secretKey === "" || webhookSecret === "") return undefined;
  const plans = PlanConfig.plansOf(env);
  if (plans === undefined) return undefined;
  if (![...plans.plans.values()].some((p) => (p.stripePrice ?? "") !== ""))
    return undefined;
  const apiBase = env.STRIPE_API_BASE.trim();
  const portal = env.STRIPE_PORTAL_CONFIGURATION.trim();
  return {
    secretKey,
    webhookSecret,
    apiBase: (apiBase !== "" ? apiBase : "https://api.stripe.com").replace(
      /\/+$/,
      "",
    ),
    portalConfiguration: portal !== "" ? portal : null,
    plans,
  };
}

/** Stripe refused or couldn't be reached: `status` is Stripe's, or 502. */
class StripeError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

type Param =
  | string
  | number
  | boolean
  | null
  | readonly Param[]
  | { readonly [k: string]: Param };

/** Stripe's form encoding: nested keys as a[b][c], arrays as a[0], nulls left out. */
function formEncode(params: { readonly [k: string]: Param }): string {
  const out = new URLSearchParams();
  const walk = (key: string, v: Param): void => {
    if (v === null) return;
    if (Array.isArray(v)) {
      const list: readonly Param[] = v;
      list.forEach((x, i) => walk(key + "[" + String(i) + "]", x));
    } else if (typeof v === "object")
      for (const [k, x] of Object.entries(v)) walk(key + "[" + k + "]", x);
    else out.append(key, String(v));
  };
  for (const [k, v] of Object.entries(params)) walk(k, v);
  return out.toString();
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * One Stripe API call: its JSON object. A POST carries an Idempotency-Key when given, so a retried
 * request gets Stripe's first answer instead of a second object.
 */
async function stripe(
  cfg: StripeConfig,
  method: "GET" | "POST",
  path: string,
  params: { readonly [k: string]: Param },
  idempotencyKey: string | null,
): Promise<Record<string, unknown>> {
  const headers = new Headers({
    Authorization: "Bearer " + cfg.secretKey,
    "Stripe-Version": STRIPE_API_VERSION,
  });
  let url = cfg.apiBase + path;
  let body: string | null = null;
  if (method === "POST") {
    headers.set("Content-Type", "application/x-www-form-urlencoded");
    if (idempotencyKey !== null) headers.set("Idempotency-Key", idempotencyKey);
    body = formEncode(params);
  } else {
    const q = formEncode(params);
    if (q !== "") url += "?" + q;
  }
  let response: Response;
  try {
    response = await fetch(url, { method, headers, body });
  } catch (error) {
    throw new StripeError(
      502,
      "Stripe unreachable: " +
        (error instanceof Error ? error.message : String(error)),
    );
  }
  const text = await response.text();
  let value: unknown = null;
  try {
    value = JSON.parse(text);
  } catch {
    // Not JSON: reported below.
  }
  if (!response.ok) {
    const error = isRecord(value) ? value["error"] : undefined;
    const message = isRecord(error) ? error["message"] : undefined;
    throw new StripeError(
      response.status,
      typeof message === "string"
        ? message
        : "Stripe answered " + String(response.status),
    );
  }
  if (!isRecord(value))
    throw new StripeError(
      502,
      "Stripe answered with something that isn't JSON",
    );
  return value;
}

/** An object's id, given as the id or the object expanded. */
function idOf(v: unknown): string | null {
  if (typeof v === "string") return v === "" ? null : v;
  if (isRecord(v) && typeof v["id"] === "string") return v["id"];
  return null;
}

/** A string field, or null. */
function text(v: Record<string, unknown>, key: string): string | null {
  const field = v[key];
  return typeof field === "string" && field !== "" ? field : null;
}

/** The subscription fields githost reads, from Stripe's object. */
interface StripeSubscription {
  readonly id: string;
  readonly customer: string | null;
  readonly status: string;
  readonly metadata: Record<string, unknown>;
  readonly cancelAtPeriodEnd: boolean;
  readonly created: number;
  readonly priceId: string | null;
  readonly currentPeriodEnd: number | null;
}

/** Read a subscription: 502 when Stripe's answer lacks what it always sends. */
async function getSubscription(
  cfg: StripeConfig,
  subscriptionId: string,
): Promise<StripeSubscription> {
  const v = await stripe(
    cfg,
    "GET",
    "/v1/subscriptions/" + encodeURIComponent(subscriptionId),
    {},
    null,
  );
  const id = text(v, "id");
  const status = text(v, "status");
  if (id === null || status === null)
    throw new StripeError(502, "Stripe's subscription has no id or status");
  const items = isRecord(v["items"]) ? v["items"]["data"] : undefined;
  const item: unknown = Array.isArray(items) ? items[0] : undefined;
  const end = isRecord(item) ? item["current_period_end"] : undefined;
  return {
    id,
    customer: idOf(v["customer"]),
    status,
    metadata: isRecord(v["metadata"]) ? v["metadata"] : {},
    cancelAtPeriodEnd: v["cancel_at_period_end"] === true,
    created: typeof v["created"] === "number" ? v["created"] : 0,
    priceId: isRecord(item) ? idOf(item["price"]) : null,
    currentPeriodEnd: typeof end === "number" ? end : null,
  };
}

export type { Param, StripeConfig, StripeSubscription };
export {
  STRIPE_API_VERSION,
  StripeError,
  formEncode,
  getSubscription,
  idOf,
  isRecord,
  stripe,
  stripeConfig,
  text,
};
