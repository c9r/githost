// The spend aspect's wire types (program #389): what an agent spent here, on an issue or in the sessions
// a rule here started, as auth tells it, by the budget it was spent from.

/** The issue a goal names: by its number, or an issue file by its path. */
type SpendIssue = { readonly number: number } | { readonly path: string };

/** What every telling carries; the agent is the claim's, never the body's. */
interface SpendTold {
  /** The agent's owner, whose Account says who may see its money. */
  readonly ownerId: number;
  /** The agent whose budget it was spent from. */
  readonly budgetId: number;
  /** What it has spent on this, from this budget, so far. */
  readonly microUsd: number;
  /** When it last did. */
  readonly at: number;
}

/**
 * POST /spend/goal's body, from auth acting for the agent (the agent is the claim's, never the body's):
 * its running totals on one issue here, and its owner, which can() judges an agent's reach with.
 */
interface SpendGoalBody extends SpendTold {
  readonly issue: SpendIssue;
}

/** Whether the Repo keeps it: false when the issue isn't here, or the agent can't read this repository. */
interface SpendGoalAnswer {
  readonly accepted: boolean;
}

/** POST /spend/spent's body, from auth acting for the agent at work on the issue: its budget is used up. */
interface SpendSpentBody {
  readonly ownerId: number;
  readonly chain: readonly number[];
  readonly budgetId: number;
  readonly issue: SpendIssue;
  /** When money last came into the budget: each funding is heard of once. */
  readonly funded: number;
}

/**
 * One agent's spend on one issue here from one budget, as GET /spend answers them: an issue file by its
 * path now (even one kept by the number it holds), a numbered issue by its number.
 */
interface SpendRow extends SpendTold {
  readonly issue: SpendIssue;
  /** The issue's title now; null where it has none. */
  readonly title: string | null;
  readonly agentId: number;
}

/**
 * GET /spend: the largest rows, largest first. Unfiltered: who may see each agent's money is auth's
 * to say (requireBudgetReader), and the reader filters these before showing any. `more` when rows
 * were left out past the limit.
 */
interface SpendRows {
  readonly rows: readonly SpendRow[];
  readonly more: boolean;
}

/**
 * POST /spend/rule's body, from auth acting for the agent (the agent is the claim's, never the body's):
 * its running totals in the sessions one rule here started. A rule is a session's cause: its kind
 * ("mod" for a register.ts hook) and hook ("" for a kind without one).
 */
interface SpendRuleBody extends SpendTold {
  readonly kind: string;
  readonly hook: string;
  readonly microUsd: number;
  readonly turns: number;
  readonly sessions: number;
  readonly firstAt: number;
  readonly lastAt: number;
}

/** One agent's totals in one rule's sessions, as GET /spend/rules answers them. */
interface SpendRuleRow {
  readonly kind: string;
  readonly hook: string;
  readonly agentId: number;
}

/**
 * GET /spend/rules: the largest rows, largest first. Unfiltered, as GET /spend: the reader asks auth
 * which agents' budgets the viewer may read, and shows only those. `more` when rows were left out.
 */
interface SpendRuleRows {
  readonly rows: readonly SpendRuleRow[];
  readonly more: boolean;
}

export type {
  SpendRuleBody as RuleBody,
  SpendRuleRow as RuleRow,
  SpendRuleRows as RuleRows,
  SpendRow as Row,
  SpendRows as Rows,
  SpendTold as Told,
  SpendGoalAnswer as GoalAnswer,
  SpendGoalBody as GoalBody,
  SpendSpentBody as SpentBody,
  SpendIssue as Issue,
};
