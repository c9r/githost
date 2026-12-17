// POST /runner/start-secrets, at an agent's owner: what decides the codespace secrets an agent's container
// start gets (program projects/keys/notebooks/codespace-secrets.md, "Which apply to an agent's start").
// Only the engine's claim for that container (`container`, for one agent) asks, and only while the agent is
// this account's own, live, with a container runner. The rest is read at the agent (GET /session/start-of,
// 1): who it answers to, its goal's repository and Remote Control, as they are now, so a chain re-rooted
// or a goal set anew moves the next start with it. Never from what the engine or the container says.
import { HttpError } from "@githost/lib/http-error";
import type * as Account from "../account/account.ts";
import * as AccountSql from "../account/account-sql.ts";
import * as AgentsSql from "../agents/agents-sql.ts";
import * as SessionClient from "../session/session-client.ts";
import { signService } from "../sign.ts";
import type * as Runner from "./runner.ts";
import * as RunnerOps from "./runner-ops.ts";
import * as RunnerSql from "./runner-sql.ts";

const notFound = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "Not Found" });

async function startSecrets(
  access: Account.ContextAccess,
): Promise<Runner.StartSecrets> {
  const { context, rid } = access;
  const agentId = RunnerOps.containerAgentOf(access);
  const owner = AccountSql.select(context.sql);
  if (
    owner === undefined ||
    owner.type === "Bot" ||
    owner.revokedAt !== null ||
    owner.retiredAt !== null
  )
    throw notFound();
  const agent = AgentsSql.selectOwned(context.sql, agentId);
  const runner = RunnerSql.selectByAgent(context.sql, owner.accountId, agentId);
  if (
    agent === undefined ||
    !agent.made ||
    agent.revokedAt !== null ||
    runner === undefined ||
    runner.revokedAt !== null
  )
    throw notFound();
  const token = await signService({
    keys: context.env.SERVICE_KEYS,
    purpose: "start-secrets",
    aud: ["auth"],
    acting: { for: owner.accountId },
    rid,
  });
  const start = await SessionClient.getStartOf(
    { AccountDomain: context.env.AccountDomain, token },
    { accountId: agentId },
  );
  return { agentId, ownerId: owner.accountId, ...start };
}

export { startSecrets };
