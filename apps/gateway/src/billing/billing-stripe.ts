// Stripe, by fetch (docs/selfhost/deploy.md "Billing with Stripe"). No SDK: githost makes four calls
// (customer, Checkout Session, portal session, subscription read) and verifies one signature, so
// a few dozen lines of form encoding and WebCrypto are easier to read, count and test than a
// multi-megabyte client built for Node. Every call is one subrequest, made inside the account's
// Durable Object, never in a loop.
import type { Env } from "../env";
import { plansOf, type Plans } from "../plans";

/** The API version githost is written against; sent on every call, and the webhook endpoint's. */
export const STRIPE_API_VERSION = "2026-11-18.endive";

export interface StripeConfig {
  secretKey: string;
  webhookSecret: string;
  /** https://api.stripe.com, or stripe-mock (tests) through STRIPE_API_BASE. */
  apiBase: string;
  /** A customer portal configuration (bpc_…), or undefined: the account's default configuration. */
  portalConfiguration: string | undefined;
  plans: Plans;
}

/**
 * Billing is on only when the operator configured all of it: the two Stripe secrets and a plans
 * block with at least one plan that has a Stripe price. Otherwise undefined, and every billing
 * route answers 404 as if it didn't exist.
 */
export function stripeConfig(env: Env): StripeConfig | undefined {
  // Unset and empty (or blank) are the same: not configured.
  const secretKey = (env.STRIPE_SECRET_KEY ?? "").trim();
  const webhookSecret = (env.STRIPE_WEBHOOK_SECRET ?? "").trim();
  if (secretKey === "" || webhookSecret === "") return undefined;
  const plans = plansOf(env);
  if (
    plans === undefined ||
    !Object.values(plans.plans).some(
      (p) => p.stripePrice !== undefined && p.stripePrice !== "",
    )
  )
    return undefined;
  const apiBase = (env.STRIPE_API_BASE ?? "").trim();
  const portal = (env.STRIPE_PORTAL_CONFIGURATION ?? "").trim();
  return {
    secretKey,
    webhookSecret,
    apiBase: (apiBase !== "" ? apiBase : "https://api.stripe.com").replace(
      /\/+$/,
      "",
    ),
    portalConfiguration: portal !== "" ? portal : undefined,
    plans,
  };
}

export class StripeError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code: string | null = null,
  ) {
    super(message);
  }
}

type Param =
  | string
  | number
  | boolean
  | null
  | undefined
  | Param[]
  | { [k: string]: Param };

/** Stripe's form encoding: nested keys as a[b][c], arrays as a[0], nulls left out. */
export function formEncode(params: Record<string, Param>): string {
  const out = new URLSearchParams();
  const walk = (key: string, v: Param) => {
    if (v === null || v === undefined) return;
    if (Array.isArray(v)) v.forEach((x, i) => walk(`${key}[${i}]`, x));
    else if (typeof v === "object")
      for (const [k, x] of Object.entries(v)) walk(`${key}[${k}]`, x);
    else out.append(key, String(v));
  };
  for (const [k, v] of Object.entries(params)) walk(k, v);
  return out.toString();
}

/**
 * One Stripe API call. POSTs carry an Idempotency-Key when given, so a retried request (ours, or
 * a concurrent one for the same account) gets Stripe's first answer instead of a second object.
 */
export async function stripe<T>(
  cfg: StripeConfig,
  method: "GET" | "POST" | "DELETE",
  path: string,
  params: Record<string, Param> = {},
  idempotencyKey?: string,
): Promise<T> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${cfg.secretKey}`,
    "stripe-version": STRIPE_API_VERSION,
  };
  let url = `${cfg.apiBase}${path}`;
  let body: string | null = null;
  const key = idempotencyKey ?? "";
  if (method === "POST") {
    headers["content-type"] = "application/x-www-form-urlencoded";
    if (key !== "") headers["idempotency-key"] = key;
    body = formEncode(params);
  } else {
    // GET and DELETE carry their params in the query string.
    if (method === "DELETE" && key !== "") headers["idempotency-key"] = key;
    const q = formEncode(params);
    if (q !== "") url += `?${q}`;
  }
  let res: Response;
  try {
    res = await fetch(url, { method, headers, body });
  } catch (e) {
    throw new StripeError(502, `Stripe unreachable: ${(e as Error).message}`);
  }
  const text = await res.text();
  let v: unknown = null;
  try {
    v = JSON.parse(text);
  } catch {
    // not JSON: reported below
  }
  if (!res.ok) {
    const err = (v as { error?: { message?: string; code?: string } } | null)
      ?.error;
    throw new StripeError(
      res.status,
      err?.message ?? `Stripe answered ${res.status}`,
      err?.code ?? null,
    );
  }
  if (v === null || typeof v !== "object")
    throw new StripeError(
      502,
      "Stripe answered with something that isn't JSON",
    );
  return v as T;
}

// ---- the objects githost reads (only the fields it uses) ----

export interface StripeSubscription {
  id: string;
  customer: string | { id: string };
  status:
    | "incomplete"
    | "incomplete_expired"
    | "trialing"
    | "active"
    | "past_due"
    | "canceled"
    | "unpaid"
    | "paused";
  metadata: Record<string, string> | null;
  cancel_at_period_end: boolean;
  cancel_at: number | null;
  /** Read defensively, as optional: Stripe always sends these, but a missing one isn't trusted to be there. */
  created?: number | undefined;
  items?:
    | {
        data?:
          | {
              price?: { id: string } | undefined;
              current_period_end?: number | undefined;
            }[]
          | undefined;
      }
    | undefined;
}

export const idOf = (
  v: string | { id: string } | null | undefined,
): string | null => (typeof v === "string" ? v : (v?.id ?? null));
