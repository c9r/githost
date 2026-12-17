// What agents spent on an issue, told to that issue's repository (program #389, "Coming back, see
// what the money went to"), by the budget it was spent from: after each spend, what that agent has
// spent on it from this budget goes to the Repo, which keeps it for "where the work stands" and the
// issue sidebar, shown only to whoever may read the agent's budget. And that the budget was used up,
// for the repository's hooks.
//
// - Only a goal that names an issue or issue file goes (goalKey `owner/name#12` or `owner/name:path`);
//   words alone and "not said" stay here.
// - The message is the goal and the agent, so spends while one waits merge into it (QueueSql.ensure),
//   and it sends the sum as it stands when it runs, kept as the larger at the Repo, so a retry or a
//   late one changes nothing.
// - The Repo keeps it only for an issue there, while the agent can read that repository (rev-auth). A
//   refusal, or a repository that isn't there, leaves the total here under its goal, as the agent named
//   it: the agent's own page still says what it was set on (rev-auth, program#393), and the next report
//   tells it again, so a refusal from a bug or a state that passes clears once it's fixed.
// - Calls: the repository's id from the directory (1), then the Repo (1).
import { reads } from "@githost/directory/d1";
import { repoByName } from "@githost/directory/read";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as SpendClient from "@githost/repo/spend-client";
import type * as Spend from "@githost/repo/spend";
import type * as Account from "../account/account.ts";
import type * as Budget from "../budget/budget.ts";
import * as Ledger from "../budget/ledger.ts";
import * as LedgerSql from "../budget/ledger-sql.ts";
import { signService } from "../sign.ts";

/** usage/goal: tell this goal's repository what an agent has spent on it from this budget so far. */
interface UsageGoalMessage {
  readonly type: "usage/goal";
  /** goalKey: `owner/name#12` or `owner/name:path`. */
  readonly goal: string;
  readonly agentId: number;
  /** The agent's chain, its maker first. */
  readonly chain: readonly number[];
}

/** Calls a usage/goal message makes: the directory, then the Repo. */
const GOAL_COST = 2;

const GOAL_KEY =
  /^([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)(?:#([1-9][0-9]*)|:(.+))$/;

/** The repository and issue a goal key names, or undefined for words, "not said", or no key. */
function targetOf(
  goal: string,
): { owner: string; name: string; issue: Spend.Issue } | undefined {
  const m = GOAL_KEY.exec(goal);
  if (m === null) return undefined;
  const [, owner, name, number, path] = m;
  if (owner === undefined || name === undefined) return undefined;
  if (number !== undefined)
    return { owner, name, issue: { number: Number(number) } };
  return path === undefined ? undefined : { owner, name, issue: { path } };
}

/** Whether a goal is told to a repository: one naming an issue or issue file. */
const isTold = (goal: string): boolean => targetOf(goal) !== undefined;

/** `agentId` spent on `goal`: its repository is to hear, in the caller's transaction. */
function noteGoal(
  context: Account.Context,
  goal: string,
  agentId: number,
  chain: readonly number[],
): void {
  if (!isTold(goal)) return;
  QueueSql.ensure<UsageGoalMessage>(
    context.sql,
    { type: "usage/goal", goal, agentId, chain },
    { priority: Queue.PRIORITY_BACKGROUND },
  );
}

/** The Repo a goal names, and a token for telling it of `agentId`; undefined when it isn't there (1 call). */
async function repoOf(
  context: Account.Context,
  goal: string,
  agentId: number,
): Promise<
  | {
      readonly access: Parameters<typeof SpendClient.tellGoal>[0];
      readonly repoId: number;
      readonly issue: Spend.Issue;
    }
  | undefined
> {
  const target = targetOf(goal);
  if (target === undefined) return undefined;
  const repo = await repoByName(
    reads(context.env.directory),
    target.owner,
    target.name,
  );
  if (repo === undefined) return undefined;
  const token = await signService({
    keys: context.env.SERVICE_KEYS,
    purpose: "usage/goal",
    aud: ["repo"],
    acting: { for: agentId },
    rid: crypto.randomUUID(),
  });
  return {
    access: { RepoDomain: context.env.RepoDomain, token },
    repoId: repo.id,
    issue: target.issue,
  };
}

/** The usage/goal message: throws on a failed call, so the queue tries it again. */
async function tellGoal(
  context: Account.Context,
  { goal, agentId, chain }: UsageGoalMessage,
): Promise<void> {
  const { entity } = context;
  if (entity.type !== "Bot") return;
  const used = Ledger.usedBy(
    LedgerSql.booksOf(context),
    agentId,
    (u) => u.goal === goal,
  );
  if (used.length === 0) return;
  // Not there (yet, or any more): kept here, and asked again at the next report.
  const repo = await repoOf(context, goal, agentId);
  if (repo === undefined) return;
  // Refused or not, the total stays under its goal here; only the Repo's board is gated.
  await SpendClient.tellGoal(repo.access, repo.repoId, {
    ownerId: entity.ownerId,
    chain,
    budgetId: entity.accountId,
    issue: repo.issue,
    microUsd: used.reduce((sum, u) => sum + u.microUsd, 0),
    at: Math.max(...used.map((u) => u.lastAt)),
  });
}

/**
 * The budget/spent message: the issue's repository hears that the budget it was worked on from is used
 * up, for its hooks. Throws on a failed call, so the queue tries it again.
 */
async function tellSpent(
  context: Account.Context,
  { goal, agentId, chain, funded }: Budget.SpentMessage,
): Promise<void> {
  const { entity } = context;
  if (entity.type !== "Bot") return;
  const repo = await repoOf(context, goal, agentId);
  if (repo === undefined) return;
  await SpendClient.tellSpent(repo.access, repo.repoId, {
    ownerId: entity.ownerId,
    chain,
    budgetId: entity.accountId,
    issue: repo.issue,
    funded,
  });
}

export type { UsageGoalMessage as GoalMessage };
export { GOAL_COST, isTold, noteGoal, targetOf, tellGoal, tellSpent };
