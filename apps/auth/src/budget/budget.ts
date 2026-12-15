// The budget aspect's wire types: an agent's spend limit, its spend and what it allotted its
// children, in micro-dollars, with the ledger that explains them.

/** Ledger rows an agent keeps: the newest. */
const KEEP_LEDGER = 500;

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
  readonly at: number;
  readonly kind: BudgetKind;
  readonly amount: number;
  /** The account that acted; null for the agent's own spend. */
  readonly by: number | null;
  /** The other account an allotment or return was with. */
  readonly other: number | null;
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

/** PUT /budget/children/:id's answer. */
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
export { KEEP_LEDGER };
