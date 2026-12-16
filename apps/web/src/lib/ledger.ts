// An agent's budget ledger as its page reads it: a row, the state before it, and what it did.
import { usdExact } from "./money.ts";

export interface LedgerEntry {
  id: string;
  at: number;
  kind: "set" | "spend" | "allot" | "release" | "fund" | "return" | "returned";
  amount: number;
  by: string | null;
  session: string | null;
  /** Whom the money went to or came from; for a spend, the agent that spent it, when it's another. */
  agent: string | null;
  /** What a spend bought; null for every other kind. */
  tokens: { uncached: number; cached: number; output: number } | null;
  /** The state after it. */
  budget: number | null;
  spent: number;
  allotted: number;
  /** The state before a change that isn't a spend (what a set moved from); null for a spend. */
  before: LedgerState | null;
}

export interface LedgerState {
  budget: number | null;
  spent: number;
  allotted: number;
}

/**
 * What a ledger row did, beyond its amount. A set reads "Lowered to $X", "Raised to $X" or "Budget
 * set to $X" (the first, or when the row before it isn't kept), the number as it was set, with how
 * much it moved (`delta`, signed; null when it isn't known). A child's return says, of what this
 * agent gave it, what the child spent (`spent`): the amount is what came back.
 */
export function ledgerChange(e: LedgerEntry): {
  set: {
    verb: "Lowered to" | "Raised to" | "Budget set to";
    to: string;
    delta: number | null;
  } | null;
  spent: number | null;
} {
  const before = e.before;
  if (e.kind === "set") {
    const from = before?.budget ?? null;
    const to = usdExact(e.budget ?? e.amount);
    if (from === null || e.budget === null || from === e.budget)
      return { set: { verb: "Budget set to", to, delta: null }, spent: null };
    return {
      set: {
        verb: e.budget < from ? "Lowered to" : "Raised to",
        to,
        delta: e.budget - from,
      },
      spent: null,
    };
  }
  if (e.kind === "returned" && before !== null) {
    const spent = e.spent - before.spent;
    return { set: null, spent: spent > 0 ? spent : null };
  }
  return { set: null, spent: null };
}
