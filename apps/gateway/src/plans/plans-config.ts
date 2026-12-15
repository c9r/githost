// Plans: named sets of limits an operator configures (docs/selfhost/deploy.md, "Plans and limits").
//
// Off unless the operator sets PLANS. With it unset, nothing here makes a call, stores a row or
// refuses anything: githost behaves exactly as without this module. Nothing names a particular
// host: githost.ai's plans are configuration, like anyone else's.
//
// PLANS is JSON:
//   {"default": "free", "grace": 1.1,
//    "plans": {"free": {"label": "Free", "limits": {"ciMinutes": 500, "storage": 1000000000}},
//              "paid": {"label": "Paid", "price": "$10 a month", "stripePrice": "price_…",
//                       "limits": {"ciMinutes": 3000, "storage": 25000000000}}}}
// A plan with "listed": false is the operator's own (no limits, for its dogfood): an administrator
// sets it on an account (PUT /api/v3/admin/accounts/:login/plan); pricing never shows or offers it.
// Limits: `ciMinutes` (CI job minutes a calendar month, UTC: each job's run time rounded up, as
// GitHub counts them), `storage` (bytes of live packs), `repositories`, `agents`. A missing limit
// is no limit. A plan's numbers are where warnings start (80% and 100%); what would cost more is
// refused only past the number times `grace` (default 1.1), and a CI job already running always
// finishes. Limits are in units people can predict; what a push costs the operator in engine
// time is recorded for the operator but is never a limit (program repository,
// projects/managed/notebooks/costs.md).

export interface Limits {
  /** CI minutes a month: the sum of each job's run time, rounded up to a minute per job. */
  ciMinutes?: number | undefined;
  /** Bytes of live packs across the account's repositories. */
  storage?: number | undefined;
  /** Repositories the account owns. */
  repositories?: number | undefined;
  /** Agents the account owns. */
  agents?: number | undefined;
}

export interface Plan {
  label: string;
  description?: string | undefined;
  /** false: the operator's own plan (its dogfood, say), set only by an administrator and never shown or offered. */
  listed?: boolean | undefined;
  /** What it costs, for people (free text, e.g. "$10 a month"); absent: no price is shown. */
  price?: string | undefined;
  /** The Stripe price that buys this plan (billing's Checkout). */
  stripePrice?: string | undefined;
  limits: Limits;
}

/** PLANS as written: a plan may leave out its limits, and the whole may leave out `grace`. */
interface RawPlans {
  default: string;
  grace?: number | undefined;
  plans: Record<string, Omit<Plan, "limits"> & { limits?: Limits | undefined }>;
}

export interface Plans {
  /** The plan an account has until it chooses another. */
  default: string;
  /** How far past a plan's number usage may go before it is refused (default 1.1: 10% grace). */
  grace: number;
  plans: Record<string, Plan>;
}

export const LIMIT_KEYS = [
  "ciMinutes",
  "storage",
  "repositories",
  "agents",
] as const;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Why a PLANS value is unusable, or undefined when it is fine. Pure; for setup and tests. */
export function plansError(raw: string): string | undefined {
  let v: unknown;
  try {
    v = JSON.parse(raw) as unknown;
  } catch {
    return "PLANS is not JSON";
  }
  if (!isRecord(v)) return "PLANS must be an object";
  const p = v;
  if (!isRecord(p.plans))
    return "PLANS.plans must be an object of plans by name";
  const names = Object.keys(p.plans);
  if (names.length === 0) return "PLANS.plans names no plan";
  if (typeof p.default !== "string" || !names.includes(p.default))
    return `PLANS.default must name one of the plans (${names.join(", ")})`;
  if (
    p.grace !== undefined &&
    (typeof p.grace !== "number" || !(p.grace >= 1 && p.grace <= 10))
  )
    return "PLANS.grace must be a number from 1 (no grace) to 10";
  for (const [name, plan] of Object.entries(p.plans)) {
    if (!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(name))
      return `plan name ${JSON.stringify(name)}: lowercase letters, digits, - and _`;
    if (!isRecord(plan)) return `plan ${name} must be an object`;
    const q = plan;
    if (typeof q.label !== "string" || q.label === "")
      return `plan ${name}: label is required`;
    if (q.description !== undefined && typeof q.description !== "string")
      return `plan ${name}: description must be a string`;
    if (q.price !== undefined && typeof q.price !== "string")
      return `plan ${name}: price must be a string`;
    if (q.stripePrice !== undefined && typeof q.stripePrice !== "string")
      return `plan ${name}: stripePrice must be a string`;
    if (q.listed !== undefined && typeof q.listed !== "boolean")
      return `plan ${name}: listed must be true or false`;
    if (q.listed === false && name === p.default)
      return `plan ${name}: the default plan is every new account's, so it must be listed`;
    const l = q.limits ?? {};
    if (!isRecord(l)) return `plan ${name}: limits must be an object`;
    for (const [k, n] of Object.entries(l)) {
      if (!(LIMIT_KEYS as readonly string[]).includes(k))
        return `plan ${name}: unknown limit ${k} (limits: ${LIMIT_KEYS.join(", ")})`;
      if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0)
        return `plan ${name}: limit ${k} must be a whole number ≥ 0`;
    }
  }
  return undefined;
}

export const DEFAULT_GRACE = 1.1;

/** Where usage of a plan's `limit` is refused: the limit times the grace factor, rounded down. */
export const refusedAt = (limit: number, grace: number): number =>
  Math.floor(limit * grace);

let cached: { raw: string; plans: Plans | undefined } | undefined;

/**
 * The configured plans, or undefined when plans are off (PLANS unset or empty). A malformed
 * PLANS throws on every request: an operator who meant to set limits must not get none silently.
 */
export function plansOf(env: object): Plans | undefined {
  const raw = (env as { PLANS?: string }).PLANS?.trim() ?? "";
  if (raw === "") return undefined;
  if (cached?.raw === raw) return cached.plans;
  const e = plansError(raw);
  if (e !== undefined) throw new Error(`PLANS: ${e}`);
  // plansError checked the shape; what it allows to be missing is RawPlans'.
  const p = JSON.parse(raw) as RawPlans;
  const plans: Plans = {
    default: p.default,
    grace: p.grace ?? DEFAULT_GRACE,
    plans: Object.fromEntries(
      Object.entries(p.plans).map(([k, v]) => [
        k,
        { ...v, limits: { ...(v.limits ?? {}) } },
      ]),
    ),
  };
  cached = { raw, plans };
  return plans;
}

/** Are plans on? */
export const plansOn = (env: object): boolean => plansOf(env) !== undefined;

/** The plan accounts have until they choose another; undefined when plans are off. */
export function defaultPlan(env: object): string | undefined {
  return plansOf(env)?.default;
}

/** The plan a Stripe price buys, or undefined. */
export function planByPrice(env: object, priceId: string): string | undefined {
  const p = plansOf(env);
  if (p === undefined) return undefined;
  return Object.entries(p.plans).find(
    ([, v]) => v.stripePrice === priceId,
  )?.[0];
}

/** Does any configured plan limit `k`? (When none does, nothing checks it: no call is made.) */
export function anyLimits(env: object, k: keyof Limits): boolean {
  const p = plansOf(env);
  return (
    p !== undefined &&
    Object.values(p.plans).some((v) => v.limits[k] !== undefined)
  );
}

/** The git engine's idle time in ms before its container sleeps (ENGINE_IDLE_MS; default 2 minutes: push discovery prewarms, ARCHITECTURE.md "Engine sizing and the awake set"). */
export function engineIdleMs(env: object): number {
  const v = Number((env as { ENGINE_IDLE_MS?: string }).ENGINE_IDLE_MS);
  return Number.isFinite(v) && v >= 10_000 ? v : 2 * 60_000;
}

/** The CI runner's idle tail in ms after a dispatch's last job (RUNNER_IDLE_MS; default 5 minutes). Never charged. */
export function runnerIdleMs(env: object): number {
  const v = Number((env as { RUNNER_IDLE_MS?: string }).RUNNER_IDLE_MS);
  return Number.isFinite(v) && v >= 10_000 ? v : 5 * 60_000;
}

/** The usage period of `t`: its calendar month in UTC, "YYYY-MM". */
export function periodOf(t: number): string {
  return new Date(t).toISOString().slice(0, 7);
}

/** The first instant of the month after `period`, in ms. */
export function periodEnd(period: string): number {
  const [y, m] = period.split("-").map(Number);
  if (y === undefined || m === undefined)
    throw new Error(`not a period: ${period}`);
  return Date.UTC(y, m, 1);
}
