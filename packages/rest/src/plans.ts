// An account's plan and this month's usage (docs/api/billing.md "Plan and usage"), githost's
// addition, in main's shape (the gateway's api/plan.ts planShape). The usage is the payer's
// Account's (auth's plan aspect), which decides who may read it and answers 404 with plans off,
// as if the route didn't exist.

import type * as Plan from "@githost/auth/plan";
import { getPlanUsage } from "@githost/auth/plan-client";
import { accountsByIds } from "@githost/directory/read";
import type { Deps } from "./deps.ts";
import { notFound, signedIn } from "./names.ts";

/** Each function's subrequests at most: directory queries and Domain calls together. */
export const BOUNDS = {
  viewerPlan: 2,
} as const;

const isoAt = (ms: number): string => new Date(ms).toISOString();

/** The JSON shape: snake_case, `included` and `refused_at` null where the plan has no limit. */
export function planShape(account: string, u: Plan.Usage) {
  return {
    account,
    plan: {
      name: u.plan.name,
      label: u.plan.label,
      description: u.plan.description,
      price: u.plan.price,
    },
    period: {
      name: u.period,
      start: isoAt(u.periodStart),
      end: isoAt(u.periodEnd),
    },
    ci_minutes: {
      used: u.ciMinutes.used,
      included: u.ciMinutes.included,
      refused_at: u.ciMinutes.refusedAt,
    },
    storage: {
      used_bytes: u.storage.bytes,
      included_bytes: u.storage.included,
      refused_at_bytes: u.storage.refusedAt,
    },
    repositories: { included: u.repositories.included },
    agents: { count: u.agents.count, included: u.agents.included },
    warnings: u.warnings.map((w) => ({
      code: w.code,
      level: w.level,
      message: w.message,
    })),
    // An administrator's view only: the engine minutes and the plan set for the account.
    ...(u.engineMinutes !== null ? { engine_minutes: u.engineMinutes } : {}),
    ...(u.assignment !== null
      ? {
          assignment: {
            plan: u.assignment.plan,
            source: u.assignment.source,
            reason: u.assignment.reason,
            changed_at:
              u.assignment.changedAt === null
                ? null
                : isoAt(u.assignment.changedAt),
          },
        }
      : {}),
  };
}

/**
 * `GET /user/plan`: the caller's plan and usage; an agent's is its payer's (its owner, or its
 * organization), as the Account answers it. Calls: auth's GET /plan/usage at the caller's Account
 * (1), the payer's login from the directory (1).
 */
export async function viewerPlan(deps: Deps) {
  const viewer = signedIn(deps);
  const usage = await getPlanUsage(deps.auth, { accountId: viewer.accountId });
  const payer = (await accountsByIds(deps.directory, [usage.accountId])).get(
    usage.accountId,
  );
  if (payer === undefined) throw notFound();
  return planShape(payer.login, usage);
}
