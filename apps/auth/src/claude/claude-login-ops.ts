// The Remote Control login's standing, at the owner's object (program projects/keys/notebooks/codespace-secrets.md,
// "The login"). The login itself is the person's user secret REMOTE_CONTROL_CREDENTIALS_JSON, kept with its lease in
// the person's keys object (repo's codespaces-claude aspect). What only auth can say is whether the agent the
// engine's claim names may hold it now, and whose it would be:
//
// - Who: only the engine's claim for a container (`container`, for one agent), and only while that agent is the
//   account's own, live, has a container runner, isn't stopped or retired, and has Remote Control on, turned on by
//   the person it answers to (personOf: the top of its chain, else its owner). That's read at the agent on every
//   call (GET /session/ends, 1), so a stop or a turn-off cuts the holder at its next renewal.
// - The one-time carry: the login this account's old store (sealed under the Claude ring) holds live,
//   moved into that person's secret by the engine, which alone can open the old box. Only while that
//   person is a site administrator, as the old store required of whoever kept it (Anthropic's terms).
//   The lease goes with it only when the caller's own container start holds it. Once it's tried, the old row goes,
//   so a person who later deletes their secret is never handed the old login back.
//
// Interleaving: the awaits are the agent's standing and, for a carry, the person's. The row is read after them.
import { HttpError } from "@githost/lib/http-error";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as AccountSql from "../account/account-sql.ts";
import * as AgentsSql from "../agents/agents-sql.ts";
import * as RunnerOps from "../runner/runner-ops.ts";
import * as RunnerSql from "../runner/runner-sql.ts";
import * as SessionClient from "../session/session-client.ts";
import { signService } from "../sign.ts";
import * as Claude from "./claude.ts";
import * as ClaudeSql from "./claude-sql.ts";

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

/**
 * POST /claude-login/standing: may the container's agent hold its person's login now. With `carry`, and this
 * account's old store holding a login, what the engine needs to move it into the person's secret (Claude.LoginCarry);
 * `old` says whether there is one to move.
 */
async function standing(
  access: Account.ContextAccess,
  body: Claude.LoginStandingAsk,
  now: number,
): Promise<Claude.LoginStanding> {
  const stands = await standingOf(access);
  if (stands === undefined) return { may: false, agent: null };
  const { context } = access;
  const { agentId, personId } = stands;
  if (!stands.may) return { may: false, agent: { agentId, personId } };
  const accountId = context.entity.accountId;
  const old = ClaudeSql.selectLogin(context.sql, accountId) !== undefined;
  if (!body.carry || !old)
    return { may: true, agentId, personId, old, carry: null };
  // Read once for this move.
  if (!(await AccountOps.isSiteAdminId(access, personId))) {
    console.log(
      JSON.stringify({
        event: "claude-login-carry",
        carried: false,
        why: "its person isn't a site administrator",
        accountId,
        agentId,
      }),
    );
    return { may: true, agentId, personId, old, carry: null };
  }
  // Read after the awaits.
  const row = ClaudeSql.selectLogin(context.sql, accountId);
  if (row === undefined)
    return { may: true, agentId, personId, old: false, carry: null };
  return {
    may: true,
    agentId,
    personId,
    old: true,
    carry: {
      box: row.box,
      expiresAt: row.expiresAt,
      generation: row.generation,
      // The lease goes with it only to the caller's own start, which holds it now.
      holder:
        body.boot !== null &&
        row.holder === body.boot &&
        row.holderAgent === agentId
          ? { boot: row.holder, agentId, until: now + Claude.LEASE_MS }
          : null,
    },
  };
}

/**
 * DELETE /claude-login/old: the old store's login was moved (or the person's own secret was there already), so it's
 * forgotten, for the container agent that may hold it; anyone else is refused.
 */
async function forgetOld(access: Account.ContextAccess): Promise<void> {
  const stands = await standingOf(access);
  if (stands === undefined || !stands.may)
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "This agent may not hold the login",
    });
  const { context } = access;
  ClaudeSql.deleteLogin(context.sql, context.entity.accountId);
}

/**
 * GET /claude-login: whether the old store still holds a login here and which agent holds its lease, for the
 * account's own people (the person itself, or an organization's member: its Tenant says, 1), as an agent's page
 * shows it. Nothing of the pair. Once the login is carried into its person's secret this says none; the agent
 * page reads the lease from the keys object in cs-2b, with the old store's removal.
 */
async function holding(
  access: Account.ContextAccess,
  now: number,
): Promise<Claude.LoginHolding> {
  await RunnerOps.requireRole(access, "member");
  const { context } = access;
  const row = ClaudeSql.selectLogin(context.sql, context.entity.accountId);
  if (row === undefined) return { kept: false, holder: null };
  return {
    kept: true,
    holder:
      row.holderAgent !== null &&
      row.leaseUntil !== null &&
      row.leaseUntil > now
        ? { agentId: row.holderAgent, until: row.leaseUntil }
        : null,
  };
}

export { forgetOld, holding, standing };
