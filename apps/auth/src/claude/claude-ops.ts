// The claude aspect's ops (program projects/runner/notebooks/hosted.md), at a person's or an organization's object:
// answering a container's "may I call Claude?". The credential it would call with is the owner's Codespaces secret,
// which api reads from the keys object once this says yes (api's runner-protocol.ts claude()).
import { HttpError } from "@githost/lib/http-error";
import type * as Account from "../account/account.ts";
import * as AccountSql from "../account/account-sql.ts";
import * as AgentsSql from "../agents/agents-sql.ts";
import * as BudgetClient from "../budget/budget-client.ts";
import * as RunnerOps from "../runner/runner-ops.ts";
import * as RunnerSql from "../runner/runner-sql.ts";
import * as SessionClient from "../session/session-client.ts";
import { signService } from "../sign.ts";
import * as Claude from "./claude.ts";

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

/** GET /claude: a member's read (whichMembers, 1), and with an agent of the account's, its owner's keys object (1). */
async function here(
  access: Account.ContextAccess,
  agent: string | null,
): Promise<Claude.Here> {
  await RunnerOps.requireRole(access, "member");
  const { context } = access;
  const containers = Claude.containersOn(context.env.AGENT_CONTAINERS);
  if (agent === null) return { containers, credential: null };
  const agentId = Number(agent);
  if (
    !Number.isSafeInteger(agentId) ||
    AgentsSql.selectOwned(context.sql, agentId) === undefined
  )
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not an agent of this owner",
    });
  if (!containers) return { containers, credential: null };
  const { has, notChosen } = await RunnerOps.credentialFor(access, agentId);
  return {
    containers,
    credential: has
      ? { state: "kept" }
      : notChosen === undefined
        ? { state: "none" }
        : { state: "not-chosen", secret: notChosen },
  };
}

/**
 * Why the agent's container may not start, from its budget at its own Account (1 call); undefined: it
 * may. A spent budget, its own or the one above it spends from, refuses, unless it's stopping or
 * retiring: the container is started to keep its work, and makes no message call (asked). Throws when it can't be read, so the
 * engine says githost is away and Claude Code tries again.
 */
async function budgetSpent(
  access: Account.ContextAccess,
  ownerId: number,
  agentId: number,
): Promise<string | undefined> {
  const { context, rid } = access;
  const token = await signService({
    keys: context.env.SERVICE_KEYS,
    purpose: "budget",
    aud: ["auth"],
    acting: { for: ownerId },
    rid,
  });
  const ends = await SessionClient.getEnds(
    { AccountDomain: context.env.AccountDomain, token },
    { accountId: agentId },
  );
  if (
    ends.spentAt === null ||
    ends.stoppedAt !== null ||
    ends.retiredAt !== null
  )
    return undefined;
  return SPENT;
}

const SPENT =
  "This agent's budget is spent, so the call wasn't made: whoever is above it can raise it";

/**
 * May this message call go, as the agent answers it (1): refused when it was stopped or retired, or
 * nothing is left of the budget it spends from, which takes what the call costs.
 */
async function asked(
  access: Account.ContextAccess,
  ownerId: number,
  agentId: number,
): Promise<number | Claude.Spend> {
  const { context, rid } = access;
  const token = await signService({
    keys: context.env.SERVICE_KEYS,
    purpose: "budget",
    aud: ["auth"],
    acting: { for: ownerId },
    rid,
  });
  const answer = await BudgetClient.ask(
    { AccountDomain: context.env.AccountDomain, token },
    { accountId: agentId },
  );
  if (answer.kind === "spent") return refused("budget", SPENT);
  if (answer.kind === "ended")
    return refused(
      "ended",
      answer.by === "stop"
        ? "This agent was stopped, so the call wasn't made. Its work is being saved, and whoever is above it can start it again"
        : "This agent has retired, so the call wasn't made. Its work is being saved",
    );
  return answer.budgetId;
}

/** POST /claude/spend's body: a message call, or null (a container's start, a token count). */
function parseCall(body: unknown): Claude.Call | null {
  if (body === null) return null;
  const call: unknown = Reflect.get(Object(body), "call");
  if (typeof call !== "string" || call === "" || call.length > MAX_CALL)
    throw invalid("call: the engine's id for it");
  return { call };
}

/** The longest id the engine gives a call. */
const MAX_CALL = 200;

const refused = (why: string, message: string): Claude.Spend => ({
  may: false,
  why,
  message,
});

/**
 * POST /claude/spend: may the agent the engine's claim names call Claude. The
 * engine asks before every call (and before it starts the agent's container), so nothing here is
 * remembered by anyone. Its budget is read at the agent (1): a spent one, its own or the one above it
 * spends from, refuses the call, outside the container where the agent can't change the count. So does
 * a stop, whatever the agent's budget, at its next call.
 */
async function spend(
  access: Account.ContextAccess,
  call: Claude.Call | null,
): Promise<Claude.Spend> {
  const { context } = access;
  const agentId = RunnerOps.containerAgentOf(access);
  if (!Claude.containersOn(context.env.AGENT_CONTAINERS))
    return refused(
      "off",
      "This githost doesn't run agents in its own containers",
    );
  const owner = AccountSql.select(context.sql);
  if (
    owner === undefined ||
    owner.revokedAt !== null ||
    owner.retiredAt !== null
  )
    return refused("owner", "The account this agent belongs to is closed");
  const agent = AgentsSql.selectOwned(context.sql, agentId);
  const runner = RunnerSql.selectByAgent(context.sql, owner.accountId, agentId);
  if (
    agent === undefined ||
    !agent.made ||
    agent.revokedAt !== null ||
    runner === undefined ||
    runner.revokedAt !== null
  )
    return refused("agent", "This agent is revoked, or has no container here");
  let budgetId: number | null = null;
  if (call === null) {
    const spent = await budgetSpent(access, owner.accountId, agentId);
    if (spent !== undefined) return refused("budget", spent);
  } else {
    const answer = await asked(access, owner.accountId, agentId);
    if (typeof answer !== "number") return answer;
    budgetId = answer;
  }
  return {
    may: true,
    ownerId: owner.accountId,
    agentId,
    budgetId,
    noKey:
      "There's no Claude credential for this agent to run on: " +
      (owner.type === "Organization"
        ? "an owner of " + owner.login
        : owner.login) +
      " can set ANTHROPIC_API_KEY as a Codespaces secret of " +
      owner.login,
  };
}

export { here, parseCall, spend };
