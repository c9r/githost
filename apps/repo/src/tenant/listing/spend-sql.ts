// agent_spend (migrations/listing-spend): what each of the owner's agents and everyone below it spent,
// by quarter hour, one row per agent per UTC day, and the team's money left. The step adds what the
// listing rows heard since it last ran; a read sums the rows of a few days.
import type { SqlStorage } from "@cloudflare/workers-types";
import * as CreatorPath from "@githost/lib/creator-path";

const DAY_MS = 86_400_000;
const QUARTER_MS = 15 * 60_000;
const QUARTERS = DAY_MS / QUARTER_MS;
/** Days a row is kept: an agent's own usage is the record past them. */
const KEEP_DAYS = 9;
/** The team's row. */
const TEAM = 0;

/** A UTC day's number. */
const dayOf = (at: number): number => Math.floor(at / DAY_MS);

/** A listing row with spend heard and not yet added. */
interface Pending {
  readonly accountId: number;
  readonly path: string;
  readonly pending: number;
}

function selectPending(sql: SqlStorage, limit: number): Pending[] {
  return sql
    .exec<{ accountId: number; path: string; pending: number }>(
      "SELECT account_id AS accountId, path, spend_pending AS pending FROM agent_listing " +
        "INDEXED BY agent_listing_spend_pending WHERE spend_pending > 0 LIMIT ?",
      limit,
    )
    .toArray();
}

function clearPending(sql: SqlStorage, ids: readonly number[]): void {
  for (const id of ids)
    sql
      .exec(
        "UPDATE agent_listing SET spend_pending = 0 WHERE account_id = ? RETURNING account_id",
        id,
      )
      .toArray();
}

const quartersOf = (text: string): number[] => {
  const q: unknown = JSON.parse(text);
  return Array.isArray(q) && q.length === QUARTERS
    ? q.map((n) => (typeof n === "number" ? n : 0))
    : new Array<number>(QUARTERS).fill(0);
};

/** Add `microUsd` to `accountId`'s quarter at `at` (its row read and written once): its day's total. */
function add(
  sql: SqlStorage,
  accountId: number,
  microUsd: number,
  at: number,
  leadsOf?: (held: Leads) => Leads,
): number {
  const day = dayOf(at);
  const held = sql
    .exec<{ quarters: string; leads: string | null }>(
      "SELECT quarters, leads FROM agent_spend WHERE account_id = ? AND day = ?",
      accountId,
      day,
    )
    .toArray()[0];
  const quarters =
    held === undefined
      ? new Array<number>(QUARTERS).fill(0)
      : quartersOf(held.quarters);
  const q = Math.floor((at - day * DAY_MS) / QUARTER_MS);
  quarters[q] = (quarters[q] ?? 0) + microUsd;
  const total = quarters.reduce((a, b) => a + b, 0);
  sql
    .exec(
      "INSERT INTO agent_spend (account_id, day, quarters, total, leads) VALUES (?, ?, ?, ?, ?) " +
        "ON CONFLICT (account_id, day) DO UPDATE SET quarters = excluded.quarters, " +
        "total = excluded.total, leads = excluded.leads RETURNING account_id",
      accountId,
      day,
      JSON.stringify(quarters),
      total,
      leadsOf === undefined
        ? null
        : JSON.stringify(leadsOf(readLeads(held?.leads ?? null))),
    )
    .toArray();
  return total;
}

/** An agent and what it and everyone below it spent in a day. */
type Lead = readonly [id: number, total: number];
/** A day's leads by depth: made by a person, and made by one of those. */
type Leads = readonly [readonly Lead[], readonly Lead[]];

function readLeads(text: string | null): Leads {
  const v: unknown = text === null ? null : JSON.parse(text);
  const at = (i: number): Lead[] => {
    const list: unknown = Array.isArray(v) ? v[i] : null;
    return Array.isArray(list)
      ? list.flatMap((e: unknown): Lead[] =>
          Array.isArray(e) &&
          typeof e[0] === "number" &&
          typeof e[1] === "number"
            ? [[e[0], e[1]]]
            : [],
        )
      : [];
  };
  return [at(0), at(1)];
}

/**
 * The day's `limit` top spenders at each depth, with `moved` at their new totals. Exact, because a
 * day's totals only grow: one that was outside and hasn't moved is still below everyone kept.
 * When one kept leaves its depth, its place stays empty until the next spends.
 */
function topOf(
  held: Leads,
  moved: ReadonlyMap<
    number,
    { readonly depth: number; readonly total: number }
  >,
  limit: number,
): Leads {
  const at = (depth: 0 | 1): Lead[] =>
    [
      ...held[depth].filter(([id]) => !moved.has(id)),
      ...[...moved].flatMap(([id, m]): Lead[] =>
        m.depth === depth ? [[id, m.total]] : [],
      ),
    ]
      .sort((a, b) => b[1] - a[1])
      .slice(0, limit);
  return [at(0), at(1)];
}

/** Rows older than KEEP_DAYS, at most `limit` of them. */
function prune(sql: SqlStorage, now: number, limit: number): void {
  sql
    .exec(
      "DELETE FROM agent_spend WHERE (account_id, day) IN (SELECT account_id, day FROM agent_spend " +
        "INDEXED BY agent_spend_day WHERE day < ? LIMIT ?) RETURNING account_id",
      dayOf(now) - KEEP_DAYS,
      limit,
    )
    .toArray();
}

/** The agents that spent most on `day`, by depth. */
function leads(sql: SqlStorage, day: number): Leads {
  return readLeads(
    sql
      .exec<{ leads: string | null }>(
        "SELECT leads FROM agent_spend WHERE account_id = ? AND day = ?",
        TEAM,
        day,
      )
      .toArray()[0]?.leads ?? null,
  );
}

/** The rows of `ids` from day `from` to `to`, as quarter arrays by id. */
function rows(
  sql: SqlStorage,
  ids: readonly number[],
  from: number,
  to: number,
): Map<number, { readonly day: number; readonly quarters: number[] }[]> {
  const out = new Map<
    number,
    { readonly day: number; readonly quarters: number[] }[]
  >();
  if (ids.length === 0) return out;
  for (const r of sql
    .exec<{ id: number; day: number; quarters: string }>(
      "SELECT account_id AS id, day, quarters FROM agent_spend WHERE account_id IN (" +
        ids.map(() => "?").join(", ") +
        ") AND day >= ? AND day <= ?",
      ...ids,
      from,
      to,
    )
    .toArray()) {
    const list = out.get(r.id) ?? [];
    list.push({ day: r.day, quarters: quartersOf(r.quarters) });
    out.set(r.id, list);
  }
  return out;
}

/** What one listing row adds to the team's money: what's left of its budget, and whether it has one. */
interface Money {
  readonly left: number;
  readonly limited: number;
  readonly unlimited: number;
}

const NO_MONEY: Money = { left: 0, limited: 0, unlimited: 0 };

/** A row's share of the team's money: an agent made by a person with no budget is unlimited. */
function moneyOf(r: {
  readonly spent: number | null;
  readonly budget: number | null;
  readonly allotted: number | null;
  readonly path: string;
}): Money {
  if (r.spent === null) return NO_MONEY;
  if (r.budget === null)
    return {
      left: 0,
      limited: 0,
      unlimited: CreatorPath.depthOf(r.path) === 0 ? 1 : 0,
    };
  return {
    left: Math.max(0, r.budget - r.spent - (r.allotted ?? 0)),
    limited: 1,
    unlimited: 0,
  };
}

/** The team's money moves from `before` to `after`. */
function moveMoney(sql: SqlStorage, before: Money, after: Money): void {
  const d = {
    left: after.left - before.left,
    limited: after.limited - before.limited,
    unlimited: after.unlimited - before.unlimited,
  };
  if (d.left === 0 && d.limited === 0 && d.unlimited === 0) return;
  sql
    .exec(
      "UPDATE agent_spend_total SET left = max(left + ?, 0), limited = max(limited + ?, 0), " +
        "unlimited = max(unlimited + ?, 0) RETURNING id",
      d.left,
      d.limited,
      d.unlimited,
    )
    .toArray();
}

/** Counting began, if it hadn't. */
function began(sql: SqlStorage, at: number): void {
  sql
    .exec(
      "UPDATE agent_spend_total SET since = coalesce(since, ?) RETURNING id",
      at,
    )
    .toArray();
}

function total(sql: SqlStorage): Money & { readonly since: number | null } {
  return sql
    .exec<{
      left: number;
      limited: number;
      unlimited: number;
      since: number | null;
    }>("SELECT left, limited, unlimited, since FROM agent_spend_total")
    .one();
}

export type { Money, Pending };
export {
  DAY_MS,
  NO_MONEY,
  QUARTER_MS,
  TEAM,
  add,
  began,
  clearPending,
  dayOf,
  leads,
  moneyOf,
  moveMoney,
  prune,
  rows,
  selectPending,
  topOf,
  total,
};
