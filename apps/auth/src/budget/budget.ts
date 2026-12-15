// The budget aspect's wire types: an agent's spend limit, its spend and what it allotted its
// children, in micro-dollars, with the ledger that explains them (program projects/runner/notebooks
// server.md, "Spend (V9)"). Notional USD at list prices, labeled reported: githost bills nobody
// for it. Money is integer micro-dollars throughout (1 USD = 1_000_000), so sums never drift.

/** Ledger rows an agent keeps: the newest. */
const KEEP_LEDGER = 500;
/** Ledger rows one page lists when none is asked, and the most it lists. */
const LEDGER_PAGE = 30;
const MAX_LEDGER_PAGE = 100;
/** Unknown model ids an agent remembers. */
const MAX_UNPRICED = 8;
/** The most one fund or allotment moves: a million USD, a guard against a typo. */
const MAX_AMOUNT = 1_000_000 * 1_000_000;

interface BudgetState {
  /** Micro-dollars; null: no budget (unlimited). */
  readonly budget: number | null;
  readonly spent: number;
  readonly allotted: number;
  /** Model ids priced at the dearest known model. */
  readonly unpriced: readonly string[];
  /** Since when its spend reached its budget; null while it has headroom. */
  readonly exhaustedAt: number | null;
}

type BudgetKind =
  | "set"
  | "spend"
  | "allot"
  | "release"
  | "fund"
  | "return"
  | "returned";

interface BudgetEntry {
  /** The row's id: a page's `next` is the last one's. */
  readonly id: number;
  readonly at: number;
  readonly kind: BudgetKind;
  readonly amount: number;
  /** The account that acted; null for the agent's own spend. */
  readonly by: number | null;
  /** The other account an allotment or return was with. */
  readonly other: number | null;
  /** The session a spend was reported in; null for every other kind. */
  readonly session: string | null;
  /** The state after the change, so a page of the ledger explains itself. */
  readonly budget: number | null;
  readonly spent: number;
  readonly allotted: number;
}

/** GET /budget?before=&limit=. */
interface BudgetView {
  readonly state: BudgetState;
  readonly ledger: readonly BudgetEntry[];
  /** The `before` for the next page; null: the last. */
  readonly next: number | null;
}

/** PUT /budget/children/:id: allot a child an amount, or null for unlimited. */
interface BudgetAllotBody {
  readonly amount: number | null;
}

/** PUT /budget/children/:id's answer: the creator's state after the allotment. */
type BudgetAllotted =
  | { readonly allotted: true; readonly state: BudgetState }
  /** The creator's headroom is short by this much. */
  | { readonly allotted: false; readonly short: number };

/** POST /budget/fund. */
interface BudgetFundBody {
  readonly amount: number;
}

/** POST /budget/fund's answer: whether a session stopped for its budget resumed. */
interface BudgetFunded {
  readonly state: BudgetState;
  readonly resumed: boolean;
}

/** No budget, nothing spent: an agent's state before anything is recorded. */
const NONE: BudgetState = {
  budget: null,
  spent: 0,
  allotted: 0,
  unpriced: [],
  exhaustedAt: null,
};

/** What it may still spend or hand down: budget − spent − allotted; null: unlimited. */
function headroomOf(state: BudgetState): number | null {
  return state.budget === null
    ? null
    : state.budget - state.spent - state.allotted;
}

/** Exhausted when it has a budget and no headroom left; the time it became so is kept. */
function settle(state: BudgetState, now: number): BudgetState {
  const headroom = headroomOf(state);
  const out = headroom !== null && headroom <= 0;
  return { ...state, exhaustedAt: out ? (state.exhaustedAt ?? now) : null };
}

export type {
  BudgetState as State,
  BudgetKind as Kind,
  BudgetEntry as Entry,
  BudgetView as View,
  BudgetAllotBody as AllotBody,
  BudgetAllotted as Allotted,
  BudgetFundBody as FundBody,
  BudgetFunded as Funded,
};
export {
  KEEP_LEDGER,
  LEDGER_PAGE,
  MAX_AMOUNT,
  MAX_LEDGER_PAGE,
  MAX_UNPRICED,
  NONE,
  headroomOf,
  settle,
};
