// An account's plan and this month's usage (plans, src/plans; docs/api/billing.md "Plan and usage").
// githost's additions: GitHub has no such endpoint. Every route answers 404 when PLANS is unset,
// as if it didn't exist.
//   GET /api/v3/user/plan                         the caller's (an agent: its owner's)
//   GET /api/v3/orgs/:org/plan                    an org's, for its members and agents
//   GET /api/v3/admin/accounts/:login/plan        any account's, with the operator's engine minutes (site administrators)
//   PUT /api/v3/admin/accounts/:login/plan        {plan, reason?}: set a plan (site administrators; a restore adds source, changed_at)
// Each is one Account DO call after authentication.

import { accountStub, accountStubByLogin } from "../env";
import type { UsageView } from "../plans/plans";
import { plansOn } from "../plans/plans-config";
import { ghBody, ghFail, ghJson, type Route, type V3Ctx } from "./v3";
import { param } from "./param";

const iso = (t: number) => new Date(t).toISOString();

/** The JSON shape: snake_case, `included` and `refused_at` null where the plan has no limit. */
export function planShape(u: UsageView) {
  return {
    account: u.account,
    plan: {
      name: u.plan.name,
      label: u.plan.label,
      description: u.plan.description,
      price: u.plan.price,
    },
    period: {
      name: u.period,
      start: iso(u.periodStart),
      end: iso(u.periodEnd),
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
    ...(u.engineMinutes !== undefined
      ? { engine_minutes: u.engineMinutes }
      : {}),
    ...(u.assignment !== undefined
      ? {
          assignment:
            u.assignment === null
              ? null
              : {
                  plan: u.assignment.plan,
                  source: u.assignment.source,
                  reason: u.assignment.reason,
                  changed_at:
                    u.assignment.changedAt === null
                      ? null
                      : iso(u.assignment.changedAt),
                },
        }
      : {}),
  };
}

const off = (c: V3Ctx) => {
  if (!plansOn(c.env)) ghFail(404, "Not Found");
};

async function myPlan(c: V3Ctx): Promise<Response> {
  off(c);
  const me = c.auth?.account ?? ghFail(404, "Not Found");
  const u = await accountStub(c.env, me).planUsage(me.login);
  return u === null ? ghFail(404, "Not Found") : ghJson(planShape(u));
}

async function orgPlan(c: V3Ctx): Promise<Response> {
  off(c);
  // A "user" route: the caller is signed in, so their login is never empty.
  const viewer = c.subject.siteAdmin ? "admin" : c.subject.login;
  const u = await accountStubByLogin(c.env, param(c, "org")).planUsage(viewer);
  return u === null ? ghFail(404, "Not Found") : ghJson(planShape(u));
}

async function adminPlan(c: V3Ctx): Promise<Response> {
  off(c);
  if (!c.subject.siteAdmin) ghFail(404, "Not Found");
  const u = await accountStubByLogin(c.env, param(c, "login")).planUsage(
    "admin",
  );
  return u === null ? ghFail(404, "Not Found") : ghJson(planShape(u));
}

async function setPlan(c: V3Ctx): Promise<Response> {
  off(c);
  if (!c.subject.siteAdmin) ghFail(404, "Not Found");
  const login = param(c, "login");
  const b = await ghBody(c.req);
  const plan =
    typeof b.plan === "string"
      ? b.plan
      : ghFail(422, "plan must be the name of a configured plan");
  const reason =
    typeof b.reason === "string" ? b.reason.slice(0, 500) : undefined;
  // A restore (scripts/backup.ts) gives the assignment as it was: who set it, and when.
  const source =
    b.source === undefined
      ? "admin"
      : b.source === "admin" || b.source === "stripe"
        ? b.source
        : ghFail(422, "source must be admin or stripe");
  const at =
    b.changed_at === undefined || b.changed_at === null
      ? Date.now()
      : typeof b.changed_at === "string" &&
          !Number.isNaN(Date.parse(b.changed_at))
        ? Date.parse(b.changed_at)
        : ghFail(422, "changed_at must be an ISO 8601 time");
  const r = await accountStubByLogin(c.env, login).setPlan({
    plan,
    source,
    ...(reason !== undefined ? { reason } : {}),
    at,
  });
  if (!r.ok)
    ghFail(
      422,
      `no plan ${JSON.stringify(plan)} is configured, or ${login} has no plan`,
    );
  return ghJson({ account: login, plan: r.ok ? r.plan : null });
}

export const routes: Route[] = [
  { method: "GET", pattern: "/user/plan", action: "user", handler: myPlan },
  {
    method: "GET",
    pattern: "/orgs/:org/plan",
    action: "user",
    handler: orgPlan,
  },
  {
    method: "GET",
    pattern: "/admin/accounts/:login/plan",
    action: "user",
    handler: adminPlan,
  },
  {
    method: "PUT",
    pattern: "/admin/accounts/:login/plan",
    action: "user",
    handler: setPlan,
  },
];
