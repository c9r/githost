// Plans' logic, run inside the paying account's Account DO (a person or an org). Every function
// here is synchronous SQL with no await, so each call is atomic in the DO: two pushes admitted at
// once are handled one after the other, never interleaved.
//
// What a plan limits, in units people can predict (program repository,
// projects/managed/notebooks/costs.md):
// - CI minutes: each job's run time, rounded up to a minute per job, as GitHub counts them,
//   charged by the repository's DO when the run ends. The runner's idle tail is the operator's.
// - storage: everything kept for each repository, as its Repo DO reports it (absolute, ordered):
//   live packs, release assets, CI artifacts and caches (reservations included). Logs are not
//   counted: retention bounds them.
// A plan's number is where warnings start (80%, 100%); refusing starts at the number times the
// grace factor. A CI job already running always finishes.
//
// Recorded for the operator, never limited or shown to the account: engine minutes, the git
// engine time pushes keep running, min(minutes since the repository's last push, ENGINE_IDLE_MS)
// per push, at least 1. Reads are never charged.

import type { SqlStorage } from "@cloudflare/workers-types";
import {
  engineIdleMs,
  type Plan,
  periodEnd,
  periodOf,
  plansOf,
  refusedAt,
} from "./plans-config";
import type {
  ComputeCharge,
  Notice,
  PlanChange,
  PlanChangeResult,
  PushAdmission,
  Refusal,
  UsageView,
  Warning,
} from "./plans";
import * as PlansSql from "./plans-sql";

/** Charge keys are kept this long; a repeated charge (a retried flush) arrives within minutes. */
const CHARGE_KEEP_MS = 45 * 24 * 3600_000;
/** A storage warning level clears only once storage is this far below it (no notice per flap). */
const HYSTERESIS = 0.9;

const lc = (login: string) => login.toLowerCase();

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
const monthName = (period: string) => MONTHS[Number(period.slice(5, 7)) - 1];
const nextMonthDay = (period: string) =>
  `${MONTHS[new Date(periodEnd(period)).getUTCMonth()]} 1`;
const pct = (used: number, of: number) =>
  of > 0 ? Math.floor((used / of) * 100) : 100;

/** Bytes for people: "920 MB", "1.2 GB" (decimal units, as the plans are written). */
export function formatBytes(n: number): string {
  if (n < 1e6) return `${Math.ceil(n / 1e3)} kB`;
  if (n < 1e9) return `${(n / 1e6).toFixed(n < 1e7 ? 1 : 0)} MB`;
  return `${(n / 1e9).toFixed(n < 1e10 ? 2 : 1).replace(/\.?0+$/, "")} GB`;
}

/** The account's plan: its own if still configured, else the default. Plans must be on. */
function currentPlan(
  env: object,
  sql: SqlStorage,
  account: string,
): { name: string; plan: Plan; grace: number } {
  const plans = plansOf(env);
  if (plans === undefined) throw new Error("PLANS is not set");
  const own = PlansSql.selectAccount(sql, lc(account))?.plan ?? undefined;
  const mine = own !== undefined ? plans.plans[own] : undefined;
  if (own !== undefined && mine !== undefined)
    return { name: own, plan: mine, grace: plans.grace };
  // plansOf checked that the default names one of the plans.
  const plan = plans.plans[plans.default];
  if (plan === undefined)
    throw new Error(`PLANS: default plan ${plans.default} is not defined`);
  return { name: plans.default, plan, grace: plans.grace };
}

/** Set the account's plan (billing, administrators). Setting the current plan changes nothing. */
function applyPlan(
  env: object,
  sql: SqlStorage,
  account: string,
  change: PlanChange,
): PlanChangeResult {
  const plans = plansOf(env);
  if (plans === undefined || plans.plans[change.plan] === undefined)
    return { ok: false, error: "unknown plan" };
  const row = PlansSql.selectAccount(sql, lc(account));
  if (row?.plan === change.plan) return { ok: true, plan: change.plan };
  PlansSql.setPlan(
    sql,
    lc(account),
    change.plan,
    change.source,
    change.reason ?? null,
    change.at,
  );
  return { ok: true, plan: change.plan };
}

// ---- meters ----

interface Meter {
  used: number;
  included: number;
  refusedAt: number;
}

function ciMeter(
  env: object,
  sql: SqlStorage,
  account: string,
  now: number,
): Meter | undefined {
  const { plan, grace } = currentPlan(env, sql, account);
  const included = plan.limits.ciMinutes;
  if (included === undefined) return undefined;
  return {
    used: PlansSql.selectMinutes(sql, lc(account), periodOf(now)).ci,
    included,
    refusedAt: refusedAt(included, grace),
  };
}

function storageMeter(
  env: object,
  sql: SqlStorage,
  account: string,
): Meter | undefined {
  const { plan, grace } = currentPlan(env, sql, account);
  const included = plan.limits.storage;
  if (included === undefined) return undefined;
  return {
    used: PlansSql.selectAccount(sql, lc(account))?.storage_bytes ?? 0,
    included,
    refusedAt: refusedAt(included, grace),
  };
}

const levelOf = (m: Meter): 0 | 80 | 100 =>
  m.used >= m.included ? 100 : m.used >= m.included * 0.8 ? 80 : 0;

// ---- words ----

function storageWarning(m: Meter, label: string): Warning {
  return {
    code: "storage_warning",
    level: levelOf(m) as 80 | 100,
    planLabel: label,
    ...m,
    message:
      `storage ${formatBytes(m.used)} of ${formatBytes(m.included)} (${pct(m.used, m.included)}%) on the ${label} plan. ` +
      `Over ${formatBytes(m.refusedAt)}, pushes and uploads are refused. Free space or upgrade.`,
  };
}

function ciWarning(m: Meter, label: string, now: number): Warning {
  const period = periodOf(now);
  return {
    code: "ci_minutes_warning",
    level: levelOf(m) as 80 | 100,
    planLabel: label,
    ...m,
    message:
      `CI minutes ${m.used} of ${m.included} (${pct(m.used, m.included)}%) for ${monthName(period)} on the ${label} plan. ` +
      `Over ${m.refusedAt}, new CI runs are refused until ${nextMonthDay(period)} (UTC). Upgrade to keep running.`,
  };
}

/** The account's warnings now: each metered limit it is past 80% of. */
function warningsOf(
  env: object,
  sql: SqlStorage,
  account: string,
  now: number,
): Warning[] {
  const { plan } = currentPlan(env, sql, account);
  const out: Warning[] = [];
  const s = storageMeter(env, sql, account);
  if (s !== undefined && levelOf(s) !== 0)
    out.push(storageWarning(s, plan.label));
  const c = ciMeter(env, sql, account, now);
  if (c !== undefined && levelOf(c) !== 0)
    out.push(ciWarning(c, plan.label, now));
  return out;
}

/** "Delete repositories you no longer need (largest: a/b 600 MB, a/c 300 MB)". */
function freeSpace(sql: SqlStorage, account: string): string {
  const big = PlansSql.selectLargest(sql, lc(account), 3);
  const list =
    big.length > 0
      ? ` (largest: ${big.map((r) => `${r.name} ${formatBytes(r.bytes)}`).join(", ")})`
      : "";
  return `free space by deleting repositories, releases, artifacts or caches you no longer need${list}, or upgrade`;
}

/** What a storage refusal is about: a push, or an upload (a release asset, a CI artifact or cache entry). */
export type StorageUse = "push" | "release asset" | "artifact" | "cache entry";

function storageRefusalOf(
  sql: SqlStorage,
  account: string,
  name: string,
  plan: Plan,
  m: Meter,
  adding = 0,
  use: StorageUse = "push",
): Refusal {
  const it = use === "push" ? "push" : `${use} upload`;
  const message =
    adding > 0
      ? `This ${it} would add ${formatBytes(adding)} to ${account}'s ${formatBytes(m.used)} of storage, past ${formatBytes(m.refusedAt)}, ` +
        `where the ${plan.label} plan (${formatBytes(m.included)}) refuses new storage. To store it, ${freeSpace(sql, account)}. Nothing of it was kept.`
      : `${account}'s storage is ${formatBytes(m.used)} of the ${formatBytes(m.included)} the ${plan.label} plan includes (${pct(m.used, m.included)}%), ` +
        `past ${formatBytes(m.refusedAt)}, so pushes and uploads are refused. To push again, ${freeSpace(sql, account)}. ` +
        `Nothing stored has been removed; clones, fetches and the API keep working.`;
  return {
    code: "storage_limit",
    account,
    plan: name,
    planLabel: plan.label,
    used: m.used,
    included: m.included,
    refusedAt: m.refusedAt,
    message,
  };
}

function ciRefusalOf(
  account: string,
  name: string,
  plan: Plan,
  m: Meter,
  now: number,
): Refusal {
  const period = periodOf(now);
  const message =
    `${account} has used ${m.used} CI minutes in ${monthName(period)}, past ${m.refusedAt} (the ${plan.label} plan includes ${m.included}), ` +
    `so new CI runs are refused until ${nextMonthDay(period)} (UTC). Upgrade to run sooner. ` +
    `Jobs already running finish; pushes, clones and the API keep working.`;
  return {
    code: "ci_minutes_limit",
    account,
    plan: name,
    planLabel: plan.label,
    used: m.used,
    included: m.included,
    refusedAt: m.refusedAt,
    message,
  };
}

// ---- pushes ----

/** Record the engine minutes a push to `repo` (its storage key) keeps the engine running. Never limited. */
function recordEngine(
  env: object,
  sql: SqlStorage,
  account: string,
  repo: string,
  now: number,
): void {
  const idle = Math.ceil(engineIdleMs(env) / 60_000);
  const last = PlansSql.selectLastPush(sql, lc(account), repo);
  const minutes =
    last === undefined
      ? idle
      : Math.min(idle, Math.max(1, Math.ceil((now - last) / 60_000)));
  PlansSql.addMinutes(sql, lc(account), periodOf(now), "engine", minutes);
  PlansSql.setLastPush(sql, lc(account), repo, now);
}

/**
 * A push to `repo` (its storage key) is starting: refuse it if the account's storage is past
 * where refusing starts; otherwise say how many bytes its pack may add, and any warnings.
 * Pushes are never refused or charged for time; their engine time is recorded for the operator.
 */
function admitPush(
  env: object,
  sql: SqlStorage,
  account: string,
  repo: string,
  now: number,
): PushAdmission {
  const refused = pushCheck(env, sql, account);
  if (refused !== null) return { ok: false, refusal: refused };
  recordEngine(env, sql, account, repo, now);
  const s = storageMeter(env, sql, account);
  return {
    ok: true,
    storageLeft: s !== undefined ? s.refusedAt - s.used : null,
    warnings: warningsOf(env, sql, account, now),
  };
}

/** Would a push be refused now (storage past where refusing starts)? Records nothing. */
function pushCheck(
  env: object,
  sql: SqlStorage,
  account: string,
): Refusal | null {
  const s = storageMeter(env, sql, account);
  if (s === undefined || s.used < s.refusedAt) return null;
  const { name, plan } = currentPlan(env, sql, account);
  return storageRefusalOf(sql, account, name, plan, s);
}

/** The storage refusal for a pack of `bytes` that doesn't fit what admitPush left. */
function storageRefusal(
  env: object,
  sql: SqlStorage,
  account: string,
  bytes: number,
  use: StorageUse = "push",
): Refusal {
  const { name, plan, grace } = currentPlan(env, sql, account);
  const included = plan.limits.storage ?? 0;
  const m = storageMeter(env, sql, account) ?? {
    used: 0,
    included,
    refusedAt: refusedAt(included, grace),
  };
  return storageRefusalOf(sql, account, name, plan, m, bytes, use);
}

/**
 * May an upload of `bytes` (a release asset, a CI artifact or cache entry) be stored? null when
 * it fits under where refusing starts (or storage is unlimited). Like a push, soft under
 * concurrency by at most one reservation each: the reservation counts once its repository reports.
 */
function storageRoom(
  env: object,
  sql: SqlStorage,
  account: string,
  bytes: number,
  use: StorageUse,
): Refusal | null {
  const s = storageMeter(env, sql, account);
  if (s === undefined || s.used + bytes <= s.refusedAt) return null;
  return storageRefusal(env, sql, account, bytes, use);
}

// ---- CI ----

/** May a CI dispatch start? null when it may. Runs already going are never stopped. */
function admitCompute(
  env: object,
  sql: SqlStorage,
  account: string,
  now: number,
): Refusal | null {
  const c = ciMeter(env, sql, account, now);
  if (c === undefined || c.used < c.refusedAt) return null;
  const { name, plan } = currentPlan(env, sql, account);
  return ciRefusalOf(account, name, plan, c, now);
}

/**
 * Apply CI charges, each once by key, in the month it was incurred. Returns the minutes applied,
 * and the inbox notice to send if this crossed 80% or 100% of the plan's minutes (once a month each).
 */
function chargeCompute(
  env: object,
  sql: SqlStorage,
  account: string,
  charges: readonly ComputeCharge[],
  now: number,
): { applied: number; notices: Notice[] } {
  let applied = 0;
  for (const c of charges) {
    const minutes = Math.max(0, Math.ceil(c.minutes));
    if (!PlansSql.insertCharge(sql, lc(account), c.key, c.at)) continue;
    if (minutes > 0)
      PlansSql.addMinutes(sql, lc(account), periodOf(c.at), "ci", minutes);
    applied += minutes;
  }
  PlansSql.pruneCharges(sql, lc(account), now - CHARGE_KEEP_MS);
  const notices: Notice[] = [];
  const c = ciMeter(env, sql, account, now);
  const level = c !== undefined ? levelOf(c) : 0;
  if (c !== undefined && level !== 0) {
    // Both levels are recorded; only the highest new one is sent.
    const fresh = ([80, 100] as const).filter(
      (l) =>
        l <= level &&
        PlansSql.insertNotice(
          sql,
          lc(account),
          `ci:${l}:${periodOf(now)}`,
          now,
        ),
    );
    if (fresh.length > 0) {
      const { plan } = currentPlan(env, sql, account);
      notices.push({
        key: `ci:${fresh[fresh.length - 1]}:${periodOf(now)}`,
        title: `${account}: ${ciWarning(c, plan.label, now).message}`,
      });
    }
  }
  return { applied, notices };
}

// ---- storage ----

/**
 * Repository `repo` (storage key; `name` its owner/name now) holds `bytes` of live packs, as of
 * its DO's report `seq`. Reports can arrive out of order; an older one than what's recorded
 * changes nothing. Returns the account's total, and the inbox notice to send if storage rose
 * past 80% or 100% of the plan's (again after it had fallen well below).
 */
function setRepoStorage(
  env: object,
  sql: SqlStorage,
  account: string,
  repo: string,
  name: string,
  bytes: number,
  seq: number,
  now: number,
): { total: number; notices: Notice[] } {
  const cur = PlansSql.selectRepoStorage(sql, lc(account), repo);
  if (cur !== undefined && seq <= cur.seq)
    return {
      total: PlansSql.selectAccount(sql, lc(account))?.storage_bytes ?? 0,
      notices: [],
    };
  PlansSql.upsertRepoStorage(sql, lc(account), repo, name, bytes, seq);
  const total = PlansSql.addStorage(
    sql,
    lc(account),
    bytes - (cur?.bytes ?? 0),
  );
  const s = storageMeter(env, sql, account);
  if (s === undefined) return { total, notices: [] };
  const was = PlansSql.selectAccount(sql, lc(account))?.storage_level ?? 0;
  const now_ = levelOf(s);
  if (now_ > was) {
    PlansSql.setStorageLevel(sql, lc(account), now_);
    const { plan } = currentPlan(env, sql, account);
    return {
      total,
      notices: [
        {
          key: `storage:${now_}:${now}`,
          title: `${account}: ${storageWarning(s, plan.label).message}`,
        },
      ],
    };
  }
  // Falling: a level clears only well below it, so storage hovering at a line sends no stream of notices.
  let level = was;
  while (
    level !== 0 &&
    s.used < HYSTERESIS * (level === 100 ? s.included : 0.8 * s.included)
  )
    level = level === 100 ? 80 : 0;
  if (level !== was) PlansSql.setStorageLevel(sql, lc(account), level);
  return { total, notices: [] };
}

// ---- counts ----

/** The plan's limit on `k` (repositories, agents: exact, no grace); undefined when there is none. */
function limitOf(
  env: object,
  sql: SqlStorage,
  account: string,
  k: "repositories" | "agents",
): number | undefined {
  return currentPlan(env, sql, account).plan.limits[k];
}

/** A count refusal (repositories, agents) for an account at `count` of its limit. */
function countRefusal(
  env: object,
  sql: SqlStorage,
  account: string,
  k: "repositories" | "agents",
  count: number,
): Refusal {
  const { name, plan } = currentPlan(env, sql, account);
  const max = plan.limits[k] ?? 0;
  const message =
    k === "repositories"
      ? `${account} owns ${count} repositories, as many as the ${plan.label} plan allows. Delete one you no longer need, or upgrade.`
      : `${account} has ${count} agents, as many as the ${plan.label} plan allows. Delete one you no longer need, or upgrade.`;
  return {
    code: k === "repositories" ? "repositories_limit" : "agents_limit",
    account,
    plan: name,
    planLabel: plan.label,
    used: count,
    included: max,
    refusedAt: max,
    message,
  };
}

// ---- the view ----

/** The account's plan and usage this month; `operator` adds the engine minutes. */
function usageView(
  env: object,
  sql: SqlStorage,
  account: string,
  agents: number,
  now: number,
  operator = false,
): UsageView {
  const { name, plan, grace } = currentPlan(env, sql, account);
  const period = periodOf(now);
  const m = PlansSql.selectMinutes(sql, lc(account), period);
  const row = PlansSql.selectAccount(sql, lc(account));
  const [y, mo] = period.split("-").map(Number);
  if (y === undefined || mo === undefined)
    throw new Error(`not a period: ${period}`);
  const l = plan.limits;
  return {
    account,
    plan: {
      name,
      label: plan.label,
      description: plan.description ?? null,
      price: plan.price ?? null,
    },
    period,
    periodStart: Date.UTC(y, mo - 1, 1),
    periodEnd: periodEnd(period),
    ciMinutes: {
      used: m.ci,
      included: l.ciMinutes ?? null,
      refusedAt:
        l.ciMinutes === undefined ? null : refusedAt(l.ciMinutes, grace),
    },
    storage: {
      bytes: row?.storage_bytes ?? 0,
      included: l.storage ?? null,
      refusedAt: l.storage === undefined ? null : refusedAt(l.storage, grace),
    },
    repositories: { included: l.repositories ?? null },
    agents: { count: agents, included: l.agents ?? null },
    warnings: warningsOf(env, sql, account, now),
    ...(operator
      ? {
          engineMinutes: m.engine,
          assignment:
            row !== undefined && row.plan !== null
              ? {
                  plan: row.plan,
                  source: row.source,
                  reason: row.reason,
                  changedAt: row.changed_at,
                }
              : null,
        }
      : {}),
  };
}

export {
  currentPlan,
  applyPlan,
  admitPush,
  pushCheck,
  storageRefusal,
  storageRoom,
  admitCompute,
  chargeCompute,
  setRepoStorage,
  warningsOf,
  limitOf,
  countRefusal,
  usageView,
};
