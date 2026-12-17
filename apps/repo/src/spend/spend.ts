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

export type {
  SpendGoalAnswer as GoalAnswer,
  SpendGoalBody as GoalBody,
  SpendSpentBody as SpentBody,
  SpendIssue as Issue,
};
