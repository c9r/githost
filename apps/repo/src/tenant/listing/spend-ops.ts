// Home's spend (MECHANISMS.md "Home", read 2). Each agent's own running total arrives on its listing
// row (account/spend's own); every STEP_MS one listing/spend message adds what arrived since to the
// quarter hour of the agent, each agent above it, and the team, once per row however many below it
// spent. Each row keeps its last nine days (spend-sql.ts), so once the day turns the step also rolls
// forward the rows it didn't add to. GET /agents/spend sums a reader's days from the team's row and
// each lead's.
import type { SqlStorage } from "@cloudflare/workers-types";
import * as CreatorPath from "@githost/lib/creator-path";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as TenantAuth from "../tenant-auth.ts";
import type * as Tenant from "../tenant.ts";
import type * as Listing from "./listing.ts";
import * as ListingOps from "./listing-ops.ts";
import * as ListingSql from "./listing-sql.ts";
import * as SpendSql from "./spend-sql.ts";

/** How often the step runs while anything was spent. */
const STEP_MS = 5 * 60_000;
/** Listing rows one step adds up; more queue the next at once. */
const STEP_ROWS = 100;
/** Rows one step rolls forward once the day has turned; more queue the next at once. */
const ROLL_ROWS = 50;
/** When after the day turns the step runs to roll the rows that stopped spending. */
const ROLL_AFTER_MS = 60_000;
/** Rows a step adds to at most: each listing row's agent and every agent above it, and the team. */
const ADDED_ROWS = STEP_ROWS * (CreatorPath.MAX_PATH_DEPTH + 1) + 1;
/**
 * The most one step reads and writes: the listing rows; each row it adds to or rolls, read and written
 * with its two index entries moved (its sum's and its day's); each listing row cleared with its pending
 * entry; and whether the team spent in the days kept.
 */
const STEP_MOST = {
  read: STEP_ROWS + ADDED_ROWS + ROLL_ROWS + 1,
  written: 5 * (ADDED_ROWS + ROLL_ROWS) + 2 * STEP_ROWS,
};
/** Leads one read answers: with the team's row, ≤ 20 rows read. */
const MAX_LEADS = 15;
/** Days a read answers, at most. */
const MAX_DAYS = 8;

/** listing/spend: add up what the listing rows heard. */
interface SpendStepMessage {
  readonly type: "listing/spend";
}

/** Something was spent: the step runs at the next STEP_MS. In the transaction of the row. */
function heard(context: Tenant.Context, now: number): void {
  QueueSql.ensure<SpendStepMessage>(
    context.sql,
    { type: "listing/spend" },
    {
      priority: Queue.PRIORITY_BACKGROUND,
      scheduled: Math.ceil((now + 1) / STEP_MS) * STEP_MS,
    },
  );
}

/** The listing/spend message: rows only, no calls. */
function step(context: Tenant.Context, now: number): void {
  const { sql } = context;
  context.storage.transactionSync(() => {
    const pending = SpendSql.selectPending(sql, STEP_ROWS);
    const sums = new Map<number, number>();
    let team = 0;
    for (const p of pending) {
      // Itself and each agent above it; the owner's segment is the team's.
      for (const id of CreatorPath.idsOf(p.path).slice(1))
        sums.set(id, (sums.get(id) ?? 0) + p.pending);
      team += p.pending;
    }
    for (const [id, microUsd] of sums) SpendSql.add(sql, id, microUsd, now);
    if (team > 0) SpendSql.addToTeam(sql, team, now);
    SpendSql.clearPending(
      sql,
      pending.map((p) => p.accountId),
    );
    const day = SpendSql.dayOf(now);
    const rolled = SpendSql.roll(sql, day, ROLL_ROWS);
    if (pending.length === STEP_ROWS || rolled === ROLL_ROWS)
      QueueSql.ensure<SpendStepMessage>(
        sql,
        { type: "listing/spend" },
        { priority: Queue.PRIORITY_BACKGROUND },
      );
    else if (spentWithin(sql, day + 1))
      // Something spent will still be in the days kept tomorrow: roll the rows that stop then.
      QueueSql.ensure<SpendStepMessage>(
        sql,
        { type: "listing/spend" },
        {
          priority: Queue.PRIORITY_BACKGROUND,
          scheduled: (day + 1) * SpendSql.DAY_MS + ROLL_AFTER_MS,
        },
      );
  });
}

/** Whether the team spent anything in the days kept on `day`. */
function spentWithin(sql: SqlStorage, day: number): boolean {
  const w = SpendSql.rolled(SpendSql.team(SpendSql.total(sql), day), day);
  return w.quarters.some((q) => q > 0);
}

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

/**
 * GET /agents/spend's days from `?at=`: 2 to MAX_DAYS + 1 instants, each on a quarter hour, rising,
 * the first no older than the rows kept. Each pair is one of the reader's days.
 */
function boundsOf(params: URLSearchParams, now: number): number[] {
  const at = (params.get("at") ?? "").split(",").map(Number);
  const ok =
    at.length >= 2 &&
    at.length <= MAX_DAYS + 1 &&
    at.every(
      (t, i) =>
        Number.isSafeInteger(t) &&
        t % SpendSql.QUARTER_MS === 0 &&
        (i === 0 || t > (at[i - 1] ?? 0)),
    ) &&
    (at[0] ?? 0) >= now - 10 * SpendSql.DAY_MS;
  if (!ok)
    throw invalid(
      "at: 2 to " +
        String(MAX_DAYS + 1) +
        " rising instants on quarter hours, within the days kept",
    );
  return at;
}

/** A row's quarters summed into the days between `bounds`. */
function daysOf(
  list: readonly {
    readonly day: number;
    readonly quarters: readonly number[];
  }[],
  bounds: readonly number[],
): number[] {
  const days = new Array<number>(bounds.length - 1).fill(0);
  for (const { day, quarters } of list)
    quarters.forEach((usd, q) => {
      if (usd === 0) return;
      const t = day * SpendSql.DAY_MS + q * SpendSql.QUARTER_MS;
      const i = bounds.findIndex((b, j) => t >= b && t < (bounds[j + 1] ?? b));
      if (i >= 0 && i < days.length) days[i] = (days[i] ?? 0) + usd;
    });
  return days;
}

/**
 * GET /agents/spend: the team's spend in each of the reader's days, its last hour, the money left,
 * and the leads (the agents made by a person, or where only one of them spent today, the agents
 * directly below it), at most MAX_LEADS. ≤ 200 rows read (listing.test.ts measures it).
 */
function spend(
  access: Tenant.ContextAccess,
  bounds: readonly number[],
  now: number,
): Listing.Spending {
  TenantAuth.requireInside(access);
  return spendOf(access.context.sql, bounds, now);
}

/** GET /agents/home: what stopped its agents, and what they spent, at the two reads' rows together. */
function home(
  access: Tenant.ContextAccess,
  bounds: readonly number[],
  now: number,
): Listing.Home {
  return {
    incidents: ListingOps.incidents(access),
    spend: spend(access, bounds, now),
  };
}

/**
 * The read: the team's row and the leads' (the agents a person made that spent most in the days kept,
 * or where only one of them spent, the agents right below it), at most MAX_LEADS. The leads are
 * judged by sums the step rolls forward once the day turns, so for the minutes until it reaches a row
 * that stopped spending, the order can be a place or two out; every number shown is from the rows as
 * they stand, and true.
 */
function spendOf(
  sql: SqlStorage,
  bounds: readonly number[],
  now: number,
): Listing.Spending {
  const top = SpendSql.leads(sql, 0, MAX_LEADS);
  // One made by a person, with agents of its own at work: those are what's worth telling apart.
  const below = top.length === 1 ? SpendSql.leads(sql, 1, MAX_LEADS) : [];
  const t = SpendSql.total(sql);
  const team = SpendSql.daysOf(SpendSql.team(t, SpendSql.dayOf(now)));
  return {
    days: daysOf(team, bounds),
    lastHour: daysOf(team, [now - 3_600_000, now])[0] ?? 0,
    left: t.limited === 0 ? null : t.left,
    unlimited: t.unlimited,
    since: t.since,
    leads: (below.length > 0 ? below : top).map((lead) => ({
      accountId: lead.accountId,
      login: lead.login,
      days: daysOf(SpendSql.daysOf(lead.window), bounds),
      left: lead.left,
    })),
    filling: ListingSql.fillAfter(sql) !== null,
  };
}

export type { SpendStepMessage as StepMessage };
export {
  STEP_MOST,
  MAX_DAYS,
  MAX_LEADS,
  STEP_MS,
  boundsOf,
  heard,
  home,
  spend,
  spendOf,
  step,
};
