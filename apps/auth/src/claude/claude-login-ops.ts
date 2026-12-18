// The Remote Control login's standing, at the owner's object (program projects/keys/notebooks/codespace-secrets.md,
// "The login"). The login itself is the person's user secret REMOTE_CONTROL_CREDENTIALS_JSON, kept with its lease in
// the person's keys object (repo's codespaces-claude aspect). What only auth can say is whether the agent the
// engine's claim names may hold it now, and whose it would be: only the engine's claim for a container (`container`,
// for one agent), and only while that agent is the account's own, live, has a container runner, isn't stopped or
// retired, and has Remote Control on, turned on by the person it answers to (personOf: the top of its chain, else its
// owner). That's read at the agent on every call (GET /session/ends, 1), so a stop or a turn-off cuts the holder at
// its next renewal.
import type * as Account from "../account/account.ts";
import * as AccountSql from "../account/account-sql.ts";
import * as AgentsSql from "../agents/agents-sql.ts";
import * as RunnerOps from "../runner/runner-ops.ts";
import * as RunnerSql from "../runner/runner-sql.ts";
import * as SessionClient from "../session/session-client.ts";
import { signService } from "../sign.ts";
import * as Claude from "./claude.ts";

/**
 * The agent the engine's claim names, and the person it answers to; `may` when it may hold that person's login
 * now. Undefined when it isn't this account's live agent with a container here.
 */
async function standingOf(access: Account.ContextAccess): Promise<
  | {
      readonly agentId: number;
      readonly personId: number;
      readonly may: boolean;
    }
  | undefined
> {
  const { context, rid } = access;
  const agentId = RunnerOps.containerAgentOf(access);
  const owner = AccountSql.select(context.sql);
  if (
    !Claude.containersOn(context.env.AGENT_CONTAINERS) ||
    owner === undefined ||
    owner.revokedAt !== null ||
    owner.retiredAt !== null
  )
    return undefined;
  const agent = AgentsSql.selectOwned(context.sql, agentId);
  const runner = RunnerSql.selectByAgent(context.sql, owner.accountId, agentId);
  if (
    agent === undefined ||
    !agent.made ||
    agent.revokedAt !== null ||
    runner === undefined ||
    runner.revokedAt !== null
  )
    return undefined;
  const token = await signService({
    keys: context.env.SERVICE_KEYS,
    purpose: "budget",
    aud: ["auth"],
    acting: { for: owner.accountId },
    rid,
  });
  const ends = await SessionClient.getEnds(
    { AccountDomain: context.env.AccountDomain, token },
    { accountId: agentId },
  );
  return {
    agentId,
    personId: ends.personId,
    may:
      ends.remoteControlBy !== null &&
      ends.remoteControlBy === ends.personId &&
      ends.revokedAt === null &&
      ends.retiredAt === null &&
      ends.stoppedAt === null,
  };
}

/** POST /claude-login/standing: may the container's agent hold its person's login now. */
async function standing(
  access: Account.ContextAccess,
): Promise<Claude.LoginStanding> {
  const stands = await standingOf(access);
  if (stands === undefined) return { may: false, agent: null };
  const { agentId, personId } = stands;
  if (!stands.may) return { may: false, agent: { agentId, personId } };
  return { may: true, agentId, personId };
}

export { standing };
