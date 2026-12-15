// What agents spent in sessions a rule started, told to the rule's repository (githost#114, program
// #393 journey 7), by the budget it was spent from: after each spend in a session with a `cause`, what
// that agent has spent there from this budget goes to the Repo, which keeps it for the rule's line
// under "What starts agents here", shown only to whoever may read the agent's budget (as
// usage-goal-ops.ts does for an issue).
//
// - The rule is the cause's repository, kind and identity there, opaque (a mod's hook name;
//   "" for a kind without one). Every cause kind carries `repo` with its id, so no directory read is
//   needed.
// - The message is the rule and the agent, so spends while one waits merge into it (QueueSql.ensure),
//   and it sends the sum as it stands when it runs, kept as the larger at the Repo, so a retry or a
//   late one changes nothing.
// - Unlike a goal, a cause is githost's own record of what started the session, never the agent's
//   words, so the Repo takes it without checking the agent's reach there.
// - Calls: the Repo (1).
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as SpendClient from "@githost/repo/spend-client";
import type * as Account from "../account/account.ts";
import * as Ledger from "../budget/ledger.ts";
import * as LedgerSql from "../budget/ledger-sql.ts";
import type * as Session from "../session/session.ts";
import { signService } from "../sign.ts";

/** usage/cause: tell a rule's repository what an agent has spent in the sessions it started. */
interface UsageCauseMessage {
  readonly type: "usage/cause";
  /** ruleOf. */
  readonly rule: string;
  readonly agentId: number;
}

/** Calls a usage/cause message makes: the Repo. */
const CAUSE_COST = 1;

/** The rule a session's cause names, as the ledger keeps it; null for a session started by hand. */
function ruleOf(cause: Session.Cause | null | undefined): string | null {
  if (cause === null || cause === undefined) return null;
  const repoId = cause.repo.repoId;
  if (!Number.isSafeInteger(repoId) || repoId <= 0) return null;
  const hook =
    "hook" in cause && typeof cause.hook === "string" ? cause.hook : "";
  return [String(repoId), cause.kind, hook].join(":");
}

const RULE = /^([1-9][0-9]*):([^:]+):(.*)$/s;

/** `agentId` spent in a session `rule` started: its repository is to hear, in the caller's transaction. */
function noteCause(
  context: Account.Context,
  rule: string,
  agentId: number,
): void {
  QueueSql.ensure<UsageCauseMessage>(
    context.sql,
    { type: "usage/cause", rule, agentId },
    { priority: Queue.PRIORITY_BACKGROUND },
  );
}

/** The usage/cause message: throws on a failed call, so the queue tries it again. */
async function tellCause(
  context: Account.Context,
  { rule, agentId }: UsageCauseMessage,
): Promise<void> {
  const { entity } = context;
  // An agent's owner, whose Account says who may see its money; the Repo keeps no row without one.
  if (entity.type !== "Bot" || !(entity.ownerId > 0)) return;
  const [, repoId, kind, hook] = RULE.exec(rule) ?? [];
  const used = Ledger.usedBy(
    LedgerSql.booksOf(context),
    agentId,
    (u) => u.rule === rule,
  );
  if (kind === undefined || hook === undefined || used.length === 0) return;
  const token = await signService({
    keys: context.env.SERVICE_KEYS,
    purpose: "usage/cause",
    aud: ["repo"],
    acting: { for: agentId },
    rid: crypto.randomUUID(),
  });
  await SpendClient.tellRule(
    { RepoDomain: context.env.RepoDomain, token },
    Number(repoId),
    {
      ownerId: entity.ownerId,
      budgetId: entity.accountId,
      kind,
      rule: hook,
      microUsd: used.reduce((sum, u) => sum + u.microUsd, 0),
      at: Math.max(...used.map((u) => u.lastAt)),
    },
  );
}

export type { UsageCauseMessage as CauseMessage };
export { CAUSE_COST, noteCause, ruleOf, tellCause };
