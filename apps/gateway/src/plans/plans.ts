// Plans: the types. An aspect of the Account DO (the account that owns repositories, a person or
// an org; an agent's usage is its owner's). Config: plans-config.ts. Storage: plans-sql.ts.
// Logic: plans-ops.ts. External consumers (the API, billing) import index.ts.

export type { Limits, Plan, Plans } from "./plans-config";

/** A change of plan (billing's webhooks, or an administrator). */
export interface PlanChange {
  readonly plan: string;
  readonly source: "stripe" | "admin";
  readonly reason?: string | undefined;
  /** When the change was decided (ms); kept with the plan. */
  readonly at: number;
}

export type PlanChangeResult =
  | { ok: true; plan: string }
  | { ok: false; error: "unknown plan" };

/** The stable codes of what a plan refuses (`plan_limit.code` in the API). */
export type RefusalCode =
  | "storage_limit"
  | "ci_minutes_limit"
  | "repositories_limit"
  | "agents_limit";

/** What a limit refused, and the words to say so. */
export interface Refusal {
  readonly code: RefusalCode;
  /** Who pays: the account whose plan it is. */
  readonly account: string;
  readonly plan: string;
  readonly planLabel: string;
  readonly used: number;
  /** The plan's number. */
  readonly included: number;
  /** Where refusing starts: the plan's number with its grace (counts have none). */
  readonly refusedAt: number;
  /** What was hit, the numbers, and the fixes (the plan page's URL is added where it's shown). */
  readonly message: string;
  /** Where the account's plan and usage are shown (a path on the host), when known. */
  readonly page?: string | undefined;
}

/** A warning: usage past 80% or 100% of a plan's number, not yet refused. */
export interface Warning {
  readonly code: "storage_warning" | "ci_minutes_warning";
  readonly level: 80 | 100;
  readonly planLabel: string;
  readonly used: number;
  readonly included: number;
  readonly refusedAt: number;
  /** One sentence: the numbers and where refusing starts (the plan page's URL added where shown). */
  readonly message: string;
}

/** An inbox notice to the account (a warning crossed), sent once by its key. */
export interface Notice {
  readonly key: string;
  readonly title: string;
}

/** The settings page that shows `account`'s plan: a person's Billing, or an org's settings. */
export const planPage = (account: string, org: boolean): string =>
  org
    ? `/orgs/${encodeURIComponent(account)}/settings#plan`
    : "/settings/billing";

/** A push's admission: refused, or allowed with what storage it may still add. */
export type PushAdmission =
  | { readonly ok: false; readonly refusal: Refusal }
  | {
      readonly ok: true;
      /** Bytes the push's pack may add before refusing starts; null when storage is unlimited. */
      readonly storageLeft: number | null;
      /** Lines for git's `remote:` (the account is past 80% of something), with the page. */
      readonly warnings: readonly Warning[];
      readonly page?: string | undefined;
    };

/** A CI charge, applied once by key. */
export interface ComputeCharge {
  /** Idempotency key, unique per thing charged, e.g. "ci:r12:run:3:1:job:7". */
  readonly key: string;
  readonly minutes: number;
  /** When it was incurred (ms): it counts in that month. */
  readonly at: number;
}

/** An account's plan and usage this month (GET /user/plan, the settings page, billing). */
export interface UsageView {
  readonly account: string;
  readonly plan: {
    readonly name: string;
    readonly label: string;
    readonly description: string | null;
    readonly price: string | null;
  };
  /** "YYYY-MM", UTC. */
  readonly period: string;
  readonly periodStart: number;
  readonly periodEnd: number;
  readonly ciMinutes: {
    readonly used: number;
    readonly included: number | null;
    readonly refusedAt: number | null;
  };
  readonly storage: {
    readonly bytes: number;
    readonly included: number | null;
    readonly refusedAt: number | null;
  };
  readonly repositories: { readonly included: number | null };
  readonly agents: { readonly count: number; readonly included: number | null };
  readonly warnings: readonly Warning[];
  /** Operators only (site administrators): git engine minutes this account's pushes kept running. */
  readonly engineMinutes?: number | undefined;
  /** Operators only: the plan set for this account (null: the configured default), for backups. */
  readonly assignment?: {
    readonly plan: string;
    readonly source: string | null;
    readonly reason: string | null;
    readonly changedAt: number | null;
  } | null;
}
