// Budget, an aspect of the Account DO: DO SQL (program projects/runner/notebooks/server.md "Spend").
//
// An agent's spend in notional USD (V9), held as integer micro-dollars (prices.ts). On an agent's
// own Account DO: its budget (null: none, so unlimited, as a person is), what its sessions reported
// spending (priced as each report is recorded), and what it allotted to the agents it made. Its
// headroom is budget − spent − allotted: what it may still spend or hand down. A budget only
// narrows down the tree, as the grant does: an agent with one gives each agent it makes a budget
// out of its headroom (allot), funds them from it (allot again), and gets back what a retired one
// left unspent (returned), with that agent's own reports moving up still holding their allotments.
// A ledger row at each change keeps the state after it.
//
// On a person's or org's Account DO: each agent's state in its list (setListed).
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "../migrate";
import budget0001 from "../../migrations/budget/0001-budget.sql";
import { usd } from "./prices";

export const migrations: readonly Migration[] = [
  { aspect: "budget", version: 1, name: "budget", sql: budget0001 },
];

/** Ledger rows kept per agent: the newest. */
export const KEEP_LEDGER = 500;
/** Unknown model ids remembered per agent. */
const MAX_UNPRICED = 8;

export interface State {
  /** Micro-dollars; null: no budget (unlimited). */
  readonly budget: number | null;
  readonly spent: number;
  readonly allotted: number;
  /** Model ids priced at the dearest known model. */
  readonly unpriced: readonly string[];
  /** Since when its spend reached its budget; null while it has headroom. */
  readonly exhaustedAt: number | null;
}

export const NONE: State = {
  budget: null,
  spent: 0,
  allotted: 0,
  unpriced: [],
  exhaustedAt: null,
};

export type Kind =
  | "set"
  | "spend"
  | "allot"
  | "release"
  | "fund"
  | "return"
  | "returned";

export interface Entry {
  readonly at: number;
  readonly kind: Kind;
  readonly amount: number;
  readonly by: string | null;
  readonly other: string | null;
  readonly budget: number | null;
  readonly spent: number;
  readonly allotted: number;
}

type Row = {
  budget: number | null;
  spent: number;
  allotted: number;
  unpriced: string;
  exhausted_at: number | null;
};

export function get(sql: SqlStorage): State {
  const r = sql.exec<Row>("SELECT * FROM budget WHERE k = 1").toArray()[0];
  if (r === undefined) return NONE;
  return {
    budget: r.budget,
    spent: r.spent,
    allotted: r.allotted,
    unpriced: JSON.parse(r.unpriced) as string[],
    exhaustedAt: r.exhausted_at,
  };
}

/** What it may still spend or hand down; null: unlimited. */
export const headroom = (s: State): number | null =>
  s.budget === null ? null : s.budget - s.spent - s.allotted;

function put(
  sql: SqlStorage,
  s: State,
  e: { kind: Kind; amount: number; by: string | null; other: string | null },
  now: number,
): State {
  sql.exec(
    "INSERT INTO budget (k, budget, spent, allotted, unpriced, exhausted_at) VALUES (1, ?, ?, ?, ?, ?) ON CONFLICT (k) DO UPDATE SET budget = excluded.budget, spent = excluded.spent, allotted = excluded.allotted, unpriced = excluded.unpriced, exhausted_at = excluded.exhausted_at",
    s.budget,
    s.spent,
    s.allotted,
    JSON.stringify(s.unpriced),
    s.exhaustedAt,
  );
  sql.exec(
    "INSERT INTO budget_ledger (at, kind, amount, by, other, budget, spent, allotted) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    now,
    e.kind,
    e.amount,
    e.by,
    e.other,
    s.budget,
    s.spent,
    s.allotted,
  );
  sql.exec(
    "DELETE FROM budget_ledger WHERE id <= (SELECT id FROM budget_ledger ORDER BY id DESC LIMIT 1 OFFSET ?)",
    KEEP_LEDGER,
  );
  return s;
}

/** Exhausted when it has a budget and no headroom left; the time it became so is kept. */
function settle(s: State, now: number): State {
  const h = headroom(s);
  const out = h !== null && h <= 0;
  return {
    ...s,
    exhaustedAt: out ? (s.exhaustedAt ?? now) : null,
  };
}

/** A new agent's budget, given by whoever made it (none: nothing is written). */
export function start(
  sql: SqlStorage,
  budget: number,
  by: string | null,
  now: number,
): State {
  return put(
    sql,
    settle({ ...NONE, budget }, now),
    { kind: "set", amount: budget, by, other: null },
    now,
  );
}

/**
 * Spend its sessions reported (`amount` micro-dollars, in session `session`), with any model ids
 * githost couldn't price. `exhausted`: this spend used up its budget (it had headroom before).
 */
export function spend(
  sql: SqlStorage,
  amount: number,
  unpriced: readonly string[],
  session: string,
  now: number,
): { state: State; exhausted: boolean } {
  const was = get(sql);
  const names = [...new Set([...was.unpriced, ...unpriced])].slice(
    0,
    MAX_UNPRICED,
  );
  const s = put(
    sql,
    settle({ ...was, spent: was.spent + amount, unpriced: names }, now),
    { kind: "spend", amount, by: null, other: session },
    now,
  );
  return {
    state: s,
    exhausted: was.exhaustedAt === null && s.exhaustedAt !== null,
  };
}

/**
 * Hand `amount` down to `child` (a new agent's budget, or a fund): refused with its headroom when
 * that's less. An agent without a budget may hand down any amount; it's recorded all the same.
 */
export function allot(
  sql: SqlStorage,
  amount: number,
  child: string,
  by: string,
  now: number,
): { state: State } | { short: number } {
  const was = get(sql);
  const h = headroom(was);
  if (h !== null && amount > h) return { short: Math.max(0, h) };
  return {
    state: put(
      sql,
      settle({ ...was, allotted: was.allotted + amount }, now),
      { kind: "allot", amount, by, other: child },
      now,
    ),
  };
}

/** Undo an allot whose agent wasn't made or funded after all. */
export function release(
  sql: SqlStorage,
  amount: number,
  child: string,
  by: string,
  now: number,
): State {
  const was = get(sql);
  return put(
    sql,
    settle({ ...was, allotted: Math.max(0, was.allotted - amount) }, now),
    { kind: "release", amount, by, other: child },
    now,
  );
}

/**
 * More budget, from whoever funded it. One without a budget gets one: what it has spent and
 * allotted, plus `amount`, so its headroom is `amount`. `resumed`: it was exhausted and isn't now.
 */
export function fund(
  sql: SqlStorage,
  amount: number,
  by: string,
  now: number,
): { state: State; resumed: boolean } {
  const was = get(sql);
  const base = was.budget ?? was.spent + was.allotted;
  const s = put(
    sql,
    settle({ ...was, budget: base + amount }, now),
    { kind: "fund", amount, by, other: null },
    now,
  );
  return {
    state: s,
    resumed: was.exhaustedAt !== null && s.exhaustedAt === null,
  };
}

/** What a retiring agent hands its creator: its own state. Its headroom goes back up. */
export function retiring(sql: SqlStorage, by: string, now: number): State {
  const s = get(sql);
  const h = headroom(s);
  const once =
    sql.exec("SELECT 1 FROM budget_ledger WHERE kind = 'return'").toArray()
      .length === 0;
  if (s.budget !== null && once)
    put(
      sql,
      s,
      { kind: "return", amount: Math.max(0, h ?? 0), by, other: null },
      now,
    );
  return s;
}

/**
 * On its creator: `child` retired, with `c` its state then. The creator stops holding the child's
 * budget as allotted; it holds the child's own allotments instead (those agents move up to it),
 * and the child's spend is spent. Its headroom grows by what the child left unspent. A child
 * without a budget was never allotted from it: nothing moves.
 */
export function returned(
  sql: SqlStorage,
  child: string,
  c: State,
  now: number,
): State | null {
  if (c.budget === null) return null;
  // Once per child: a retried alarm finds its row.
  if (
    sql
      .exec(
        "SELECT 1 FROM budget_ledger WHERE kind = 'returned' AND other = ?",
        child,
      )
      .toArray().length > 0
  )
    return null;
  const was = get(sql);
  const back = Math.max(0, c.budget - c.spent - c.allotted);
  return put(
    sql,
    settle(
      {
        ...was,
        spent: was.spent + c.spent,
        allotted: Math.max(0, was.allotted - c.budget + c.allotted),
      },
      now,
    ),
    { kind: "returned", amount: back, by: null, other: child },
    now,
  );
}

/** The newest ledger rows first, `before` an id for the next page. */
export function ledger(
  sql: SqlStorage,
  limit: number,
  before: number | null = null,
): (Entry & { id: number })[] {
  type R = {
    id: number;
    at: number;
    kind: string;
    amount: number;
    by: string | null;
    other: string | null;
    budget: number | null;
    spent: number;
    allotted: number;
  };
  return sql
    .exec<R>(
      "SELECT id, at, kind, amount, by, other, budget, spent, allotted FROM budget_ledger WHERE id < ? ORDER BY id DESC LIMIT ?",
      before ?? Number.MAX_SAFE_INTEGER,
      limit,
    )
    .toArray()
    .map((r) => ({ ...r, kind: r.kind as Kind }));
}

/** On an owner's Account DO: an agent's budget state in its list. */
export function setListed(sql: SqlStorage, login: string, s: State): boolean {
  return (
    sql.exec(
      "UPDATE agents SET budget = ? WHERE login_lc = ?",
      JSON.stringify(s),
      login.toLowerCase(),
    ).rowsWritten > 0
  );
}

/** An owner's list row's budget state (null: never set or spent). */
export function listedOf(r: { budget: string | null }): State | null {
  return r.budget === null ? null : (JSON.parse(r.budget) as State);
}

/** The API's shape: USD, labeled reported (what sessions said they used, at list prices). */
export function budgetOut(s: State) {
  const h = headroom(s);
  return {
    budget_usd: s.budget === null ? null : usd(s.budget),
    spent_usd: usd(s.spent),
    allotted_usd: usd(s.allotted),
    headroom_usd: h === null ? null : usd(h),
    exhausted: s.exhaustedAt !== null,
    exhausted_at:
      s.exhaustedAt === null ? null : new Date(s.exhaustedAt).toISOString(),
    basis: "reported" as const,
    unpriced_models: s.unpriced,
  };
}

export function entryOut(e: Entry & { id: number }) {
  return {
    id: e.id,
    at: new Date(e.at).toISOString(),
    kind: e.kind,
    amount_usd: usd(e.amount),
    by: e.by,
    // The session a spend was reported in; the agent an allot, release or return concerns.
    session: e.kind === "spend" ? e.other : null,
    agent: e.kind === "spend" ? null : e.other,
    budget_usd: e.budget === null ? null : usd(e.budget),
    spent_usd: usd(e.spent),
    allotted_usd: usd(e.allotted),
  };
}
