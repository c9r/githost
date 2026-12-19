// Home's spend (MECHANISMS.md "Home", read 2). Each agent's own running total arrives on its listing
// row (account/spend's own); every STEP_MS one listing/spend message adds what arrived since to the
// quarter hour of the agent, each agent above it, and the team, once per row however many below it
// spent. GET /agents/spend sums a reader's days from those rows.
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
/** Old day rows one step lets go. */
const PRUNE_ROWS = 100;
/** Rows a step adds to at most: each listing row's agent and every agent above it, and the team. */
const ADDED_ROWS = STEP_ROWS * (CreatorPath.MAX_PATH_DEPTH + 1) + 1;
/**
 * The most one step reads and writes: the listing rows, each row it adds to read and written (with its
 * day's index entry when the row is new), each listing row cleared (with its pending index entry), and
 * the old rows let go (with theirs).
 */
const STEP_MOST = {
  read: STEP_ROWS + ADDED_ROWS + PRUNE_ROWS,
  written: 2 * ADDED_ROWS + 2 * STEP_ROWS + 2 * PRUNE_ROWS,
};
/** Leads one read answers: with the team's days, ≤ 200 rows read. */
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
    const sums = new Map<number, { depth: number; microUsd: number }>();
    let team = 0;
    for (const p of pending) {
      // Itself and each agent above it; the owner's segment is the team's.
      CreatorPath.idsOf(p.path)
        .slice(1)
        .forEach((id, depth) => {
          const was = sums.get(id)?.microUsd ?? 0;
          sums.set(id, { depth, microUsd: was + p.pending });
        });
      team += p.pending;
    }
    const moved = new Map<number, { depth: number; total: number }>();
    for (const [id, { depth, microUsd }] of sums)
      moved.set(id, { depth, total: SpendSql.add(sql, id, microUsd, now) });
    if (team > 0)
      SpendSql.add(sql, SpendSql.TEAM, team, now, (held) =>
        SpendSql.topOf(held, moved, MAX_LEADS),
      );
    SpendSql.clearPending(
      sql,
      pending.map((p) => p.accountId),
    );
    SpendSql.prune(sql, now, PRUNE_ROWS);
    if (pending.length === STEP_ROWS)
      QueueSql.ensure<SpendStepMessage>(
        sql,
        { type: "listing/spend" },
        { priority: Queue.PRIORITY_BACKGROUND },
      );
  });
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
  list: readonly { readonly day: number; readonly quarters: number[] }[],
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

function spendOf(
  sql: SqlStorage,
  bounds: readonly number[],
  now: number,
): Listing.Spending {
  const from = SpendSql.dayOf(bounds[0] ?? now);
  const to = SpendSql.dayOf((bounds.at(-1) ?? now) - 1);
  const today = SpendSql.dayOf(now);
  const [top, below] = SpendSql.leads(sql, today);
  // One made by a person, with agents of its own at work: those are what's worth telling apart.
  const ids = (top.length === 1 && below.length > 0 ? below : top).map(
    ([id]) => id,
  );
  const rows = SpendSql.rows(
    sql,
    [SpendSql.TEAM, ...ids],
    Math.min(from, SpendSql.dayOf(now - 3_600_000)),
    Math.max(to, today),
  );
  const team = rows.get(SpendSql.TEAM) ?? [];
  const t = SpendSql.total(sql);
  return {
    days: daysOf(team, bounds),
    lastHour: daysOf(team, [now - 3_600_000, now])[0] ?? 0,
    left: t.limited === 0 ? null : t.left,
    unlimited: t.unlimited,
    since: t.since,
    leads: ids.flatMap((id) => {
      const row = ListingSql.select(sql, id);
      if (row === undefined) return [];
      const b = row.spend;
      return [
        {
          accountId: id,
          login: row.login,
          days: daysOf(rows.get(id) ?? [], bounds),
          left:
            b === null || b.budget === null
              ? null
              : Math.max(0, b.budget - b.spent - b.allotted),
        },
      ];
    }),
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
