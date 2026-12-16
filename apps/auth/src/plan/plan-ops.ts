// The plan aspect's ops: a payer's plan (a person's or an organization's; an agent's is its
// owner's), its limits sent on the Account stream to the payer's Tenant (`account/plan`), and its
// usage read back from there for display. Ported from gateway's plans-ops.ts, behavior kept: the
// counters, admission and refusals moved to the Tenant (design/account.md, "plan, billing,
// notice"); Account keeps the plan and the agents limit.
import { HttpError } from "@githost/lib/http-error";
import * as TenantClient from "@githost/repo/tenant";
import * as AccountOps from "../account/account-ops.ts";
import type * as Account from "../account/account.ts";
import * as AgentsSql from "../agents/agents-sql.ts";
import { signService } from "../sign.ts";
import * as StreamOps from "../stream/stream-ops.ts";
import * as StreamSql from "../stream/stream-sql.ts";
import * as NoticeOps from "../notice/notice-ops.ts";
import * as PlanClient from "./plan-client.ts";
import * as PlanConfig from "./plan-config.ts";
import type * as Plan from "./plan.ts";
import * as PlanSql from "./plan-sql.ts";

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

const PLANS_OFF = (): HttpError =>
  new HttpError({
    status: 404,
    type: "plans-off",
    message: "This instance has no plans (PLANS is unset)",
  });

const NOT_A_PAYER = (): HttpError =>
  new HttpError({
    status: 422,
    type: "not-a-payer",
    message: "An agent's plan is its owner's: set it there",
  });

/** The usage period of `t`: its calendar month in UTC, "YYYY-MM". */
function periodOf(t: number): string {
  return new Date(t).toISOString().slice(0, 7);
}

/** The first instant of `period`'s month and of the month after it, in ms. */
function periodBounds(period: string): { start: number; end: number } {
  const y = Number(period.slice(0, 4));
  const m = Number(period.slice(5, 7));
  return { start: Date.UTC(y, m - 1, 1), end: Date.UTC(y, m, 1) };
}

function pct(used: number, of: number): number {
  return of > 0 ? Math.floor((used / of) * 100) : 100;
}

/** The payer's plan page, whole: where a refusal or a warning sends whoever reads it. */
function planUrl(context: Account.Context): string {
  return (
    context.env.PUBLIC_ORIGIN.replace(/\/+$/, "") +
    NoticeOps.planPage(context.entity)
  );
}

/** The configured plans: 404 when plans are off. */
function requirePlans(context: Account.Context): PlanConfig.Plans {
  const plans = PlanConfig.plansOf(context.env);
  if (plans === undefined) throw PLANS_OFF();
  return plans;
}

/** The payer's plan: its own if still configured, else the default. */
function currentPlan(
  plans: PlanConfig.Plans,
  assignment: Plan.Assignment | undefined,
): { readonly name: string; readonly plan: PlanConfig.PlanConfig } {
  const own =
    assignment === undefined ? undefined : plans.plans.get(assignment.plan);
  if (assignment !== undefined && own !== undefined)
    return { name: assignment.plan, plan: own };
  const fallback = plans.plans.get(plans.default);
  if (fallback === undefined)
    throw new Error("PLANS: the default plan " + plans.default + " is gone");
  return { name: plans.default, plan: fallback };
}

/**
 * Record the payer's limits on its stream (`account/plan`), in the stretch that constructs it or
 * changes its plan, so the Tenant admits against them once delivered. Nothing when plans are off
 * or the account is an agent (its owner pays). Answers the fact's seq, or null.
 */
function recordLimits(context: Account.Context, now: number): number | null {
  const { entity, sql } = context;
  if (entity.type === "Bot") return null;
  const plans = PlanConfig.plansOf(context.env);
  if (plans === undefined) return null;
  const { name } = currentPlan(
    plans,
    PlanSql.selectAssignment(sql, entity.accountId),
  );
  return StreamOps.record(
    context,
    {
      type: "account/plan",
      accountId: entity.accountId,
      limits: PlanConfig.tenantLimits(plans, name, {
        account: entity.login,
        page: planUrl(context),
      }),
    },
    now,
  );
}

/** PUT /plan's body. */
function parseChange(body: unknown, now: number): Plan.Change {
  if (!AccountOps.isRecord(body))
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "The body must be an object",
    });
  const { plan, source, reason } = body;
  if (typeof plan !== "string" || plan === "")
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "plan: a plan's name",
    });
  if (source !== "stripe" && source !== "admin")
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "source: stripe or admin",
    });
  if (reason !== undefined && reason !== null && typeof reason !== "string")
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "reason: a string, or null",
    });
  const at = typeof body["at"] === "number" ? body["at"] : now;
  return { plan, source, reason: reason ?? null, at };
}

/** The caller is billing: auth's own service claim for "stripe". */
function isBilling(access: Account.ContextAccess): boolean {
  const { caller } = access;
  return (
    caller.kind === "claims" &&
    caller.opened.iss === "auth" &&
    caller.opened.claims.kind === "service" &&
    caller.opened.claims.purpose === "stripe"
  );
}

/**
 * Set the payer's plan: billing, or a site administrator (billing sets "stripe", an administrator
 * "admin"). Its limits reach the Tenant, acked, before this answers: a 503 when they haven't, with
 * the plan set and its delivery queued. Setting the plan in force changes nothing.
 */
async function setPlan(
  access: Account.ContextAccess,
  change: Plan.Change,
): Promise<Plan.Set> {
  const { context } = access;
  const plans = requirePlans(context);
  if (isBilling(access)) {
    if (change.source !== "stripe")
      throw new HttpError({
        status: 403,
        type: "forbidden",
        message: "Billing sets a plan bought through Stripe",
      });
  } else {
    if (change.source !== "admin" || !(await AccountOps.isSiteAdmin(access)))
      throw new HttpError({
        status: 403,
        type: "forbidden",
        message: "Must be a site administrator",
      });
  }
  if (context.entity.type === "Bot") throw NOT_A_PAYER();
  if (!plans.plans.has(change.plan))
    throw new HttpError({
      status: 422,
      type: "unknown-plan",
      message:
        "No plan " +
        change.plan +
        " (plans: " +
        [...plans.plans.keys()].join(", ") +
        ")",
    });
  if (!(await assignPlan(context, change, access.rid)))
    throw new HttpError({
      status: 503,
      type: "plan-pending",
      message: "The plan is set; its limits reach the account's Tenant shortly",
    });
  return { plan: change.plan };
}

/**
 * Assign a configured plan to this payer, record its limits on the stream and deliver them: true
 * once the Tenant has acked them (or when the plan in force is asked for again), false when the
 * delivery is queued. The caller checked the plan exists. Billing's actor calls it too.
 */
async function assignPlan(
  context: Account.Context,
  change: Plan.Change,
  rid: string,
): Promise<boolean> {
  const { entity, sql } = context;
  const before = PlanSql.selectAssignment(sql, entity.accountId);
  if (before?.plan === change.plan) return true;
  PlanSql.upsertAssignment(sql, {
    accountId: entity.accountId,
    plan: change.plan,
    source: change.source,
    reason: change.reason,
    changedAt: change.at,
  });
  const seq = recordLimits(context, Date.now());
  await StreamOps.deliverNow(context, rid);
  return seq === null || StreamSql.selectCursor(sql).acked >= seq;
}

/**
 * May the caller read this payer's plan? Itself, a member when it's an organization (its Tenant
 * says, 1), auth's own call from one of its agents' Accounts, or a site administrator (1). Answers
 * whether the caller is an administrator, for the operator's fields: asked first, since one who is
 * also a member gets those fields too (an export reads who set the plan, and why, from them).
 */
async function requireReader(access: Account.ContextAccess): Promise<boolean> {
  const { context } = access;
  const { entity } = context;
  if (AccountOps.isSelf(access)) return entity.siteAdmin;
  if (agentOf(access) !== undefined) return false;
  // A person's credential, or S(api, instance-export) for one (isSiteAdminReading): usage only reads.
  if (await AccountOps.isSiteAdminReading(access)) return true;
  const principal = AccountOps.principalOf(access);
  if (
    entity.type === "Organization" &&
    principal !== undefined &&
    principal.kind === "user"
  ) {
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
    if (which.members.includes(principal.id)) return false;
  }
  throw new HttpError({
    status: 403,
    type: "forbidden",
    message: "The plan is the account's, its members' and administrators'",
  });
}

/** One of this payer's agents, when auth's own "plan" call came from that agent's Account. */
function agentOf(access: Account.ContextAccess): number | undefined {
  const { caller } = access;
  if (
    caller.kind !== "claims" ||
    caller.opened.iss !== "auth" ||
    caller.opened.claims.kind !== "service" ||
    caller.opened.claims.purpose !== "plan" ||
    caller.opened.claims.acting.kind !== "for"
  )
    return undefined;
  return caller.opened.claims.acting.id;
}

/** The plan's warnings: each metered limit the payer is past 80% of. */
function warningsOf(
  label: string,
  storage: { used: number; included: number | null },
  ci: { used: number; included: number | null },
  grace: number,
  period: string,
): Plan.Warning[] {
  const out: Plan.Warning[] = [];
  if (storage.included !== null && storage.used >= storage.included * 0.8) {
    const at = PlanConfig.refusedAt(storage.included, grace);
    out.push({
      code: "storage_warning",
      level: storage.used >= storage.included ? 100 : 80,
      planLabel: label,
      used: storage.used,
      included: storage.included,
      refusedAt: at,
      message:
        "storage " +
        PlanConfig.formatBytes(storage.used) +
        " of " +
        PlanConfig.formatBytes(storage.included) +
        " (" +
        String(pct(storage.used, storage.included)) +
        "%) on the " +
        label +
        " plan. Over " +
        PlanConfig.formatBytes(at) +
        ", pushes and uploads are refused. Free space or upgrade.",
    });
  }
  if (ci.included !== null && ci.used >= ci.included * 0.8) {
    const at = PlanConfig.refusedAt(ci.included, grace);
    const next = MONTHS[new Date(periodBounds(period).end).getUTCMonth()];
    out.push({
      code: "ci_minutes_warning",
      level: ci.used >= ci.included ? 100 : 80,
      planLabel: label,
      used: ci.used,
      included: ci.included,
      refusedAt: at,
      message:
        "CI minutes " +
        String(ci.used) +
        " of " +
        String(ci.included) +
        " (" +
        String(pct(ci.used, ci.included)) +
        "%) for " +
        (MONTHS[Number(period.slice(5, 7)) - 1] ?? period) +
        " on the " +
        label +
        " plan. Over " +
        String(at) +
        ", new CI runs are refused until " +
        (next ?? "next month") +
        " 1 (UTC). Upgrade to keep running.",
    });
  }
  return out;
}

/**
 * GET /plan/usage: the plan and this month's usage, the counters the payer's Tenant's (1). At an
 * agent: its own reader rule (itself, its person owner, an administrator), then its payer's
 * Account says (1).
 */
async function usageView(access: Account.ContextAccess): Promise<Plan.Usage> {
  const { context } = access;
  const { entity, sql, env } = context;
  const plans = requirePlans(context);
  if (entity.type === "Bot") {
    await AccountOps.requireSelfOwnerOrAdmin(access);
    const token = await signService({
      keys: env.SERVICE_KEYS,
      purpose: "plan",
      aud: ["auth"],
      acting: { for: entity.accountId },
      rid: access.rid,
    });
    return await PlanClient.getPlanUsage(
      { AccountDomain: env.AccountDomain, token },
      { accountId: entity.ownerId },
    );
  }
  const admin = await requireReader(access);
  const token = await signService({
    keys: env.SERVICE_KEYS,
    purpose: "usage",
    aud: ["repo"],
    acting: { for: entity.accountId },
    rid: access.rid,
  });
  const answer = await TenantClient.usage(
    { TenantDomain: env.TenantDomain, token },
    { tenantId: entity.accountId },
  );
  const assignment = PlanSql.selectAssignment(sql, entity.accountId);
  const { name, plan } = currentPlan(plans, assignment);
  const limits = plan.limits;
  const now = Date.now();
  const period = periodOf(now);
  const { start, end } = periodBounds(period);
  const ciUsed =
    answer.usage.period === period ? Math.ceil(answer.usage.ciSeconds / 60) : 0;
  const refused = (n: number | null): number | null =>
    n === null ? null : PlanConfig.refusedAt(n, plans.grace);
  return {
    accountId: entity.accountId,
    plan: {
      name,
      label: plan.label,
      description: plan.description,
      price: plan.price,
    },
    period,
    periodStart: start,
    periodEnd: end,
    ciMinutes: {
      used: ciUsed,
      included: limits.ciMinutes,
      refusedAt: refused(limits.ciMinutes),
    },
    storage: {
      bytes: answer.usage.storageBytes,
      included: limits.storage,
      refusedAt: refused(limits.storage),
    },
    repositories: { included: limits.repositories },
    agents: {
      count: AgentsSql.selectLiveCount(sql),
      included: limits.agents,
    },
    warnings: warningsOf(
      plan.label,
      { used: answer.usage.storageBytes, included: limits.storage },
      { used: ciUsed, included: limits.ciMinutes },
      plans.grace,
      period,
    ),
    engineMinutes: admin ? Math.ceil(answer.usage.engineSeconds / 60) : null,
    assignment:
      admin && assignment !== undefined
        ? {
            plan: assignment.plan,
            source: assignment.source,
            reason: assignment.reason,
            changedAt: assignment.changedAt,
          }
        : null,
  };
}

/**
 * The agents limit, kept here: 403 `agents_limit` when the payer has as many live agents as its
 * plan allows. Nothing when plans are off or the plan sets none.
 */
function requireAgentRoom(context: Account.Context): void {
  const plans = PlanConfig.plansOf(context.env);
  if (plans === undefined) return;
  const { entity, sql } = context;
  const { name, plan } = currentPlan(
    plans,
    PlanSql.selectAssignment(sql, entity.accountId),
  );
  const max = plan.limits.agents;
  if (max === null) return;
  const count = AgentsSql.selectLiveCount(sql);
  if (count < max) return;
  throw new HttpError({
    status: 403,
    type: "agents_limit",
    message:
      entity.login +
      " has " +
      String(count) +
      " agents, as many as the " +
      plan.label +
      " plan allows. Retire one you no longer need, or upgrade.",
    planLimit: {
      code: "agents_limit",
      account: entity.login,
      plan: name,
      used: count,
      included: max,
      refusedAt: max,
      page: planUrl(context),
    },
  });
}

export {
  assignPlan,
  currentPlan,
  parseChange,
  periodOf,
  recordLimits,
  requireAgentRoom,
  setPlan,
  usageView,
};
