// The owner's claude.ai sign-in, kept for the one opted-in agent container that holds it under Remote Control
// (program projects/keys/notebooks/claude-login.md). Remote Control won't go through the engine's door, so an
// opted-in session's Claude Code holds a real OAuth pair; this keeps that pair, sealed to the engine, and gives it
// to one holder at a time.
//
// - Where: one row at the account the deployment names (CLAUDE_LOGIN_ACCOUNT), the owner of the agents that may
//   hold it. The pair is sealed to the engine (context `claude-login a<id>`) before it gets here, so nothing in
//   auth, and nothing exported or backed up from it, holds the sign-in.
// - Who: only the engine's claim for a container (`container`, for one agent), and only while that agent is the
//   account's own, live, has a container runner, isn't stopped or retired, and its owner has Remote Control on.
//   That standing is read at the agent on every call (GET /session/ends, 1), so a stop or a turn-off cuts the
//   holder at its next renewal, and its lease is let go then and there.
// - Seeding: every call carries CLAUDE_LOGIN's digest and its pair, sealed. A digest other than the row's
//   re-seeds, before the lease is looked at: the pair replaced, the generation bumped and the lease let go, so the
//   old holder can't put the old chain back (its PUT and renewal carry the old generation).
// - The lease: one holder, so two containers never rotate each other's refresh token out. It lasts LEASE_MS and
//   githostd renews it each minute; another agent asking meanwhile hears only until when. The pair is given once
//   per container start (the engine's boot id): anything else in that container asking later gets nothing.
//
// Interleaving: the one await is the agent's standing. The row is read after it, and each write follows in the same
// synchronous stretch.
import type * as Account from "../account/account.ts";
import * as AccountSql from "../account/account-sql.ts";
import * as AgentsSql from "../agents/agents-sql.ts";
import * as RunnerOps from "../runner/runner-ops.ts";
import * as RunnerSql from "../runner/runner-sql.ts";
import * as SessionClient from "../session/session-client.ts";
import { signService } from "../sign.ts";
import * as Claude from "./claude.ts";
import * as ClaudeSql from "./claude-sql.ts";

/**
 * The agent the engine's claim names, if it may hold the sign-in now: the account's own, live, with a container
 * runner, not stopped or retired, and its Remote Control on, read at the agent (1). Undefined otherwise.
 */
async function standing(
  access: Account.ContextAccess,
): Promise<number | undefined> {
  const { context, rid } = access;
  const agentId = RunnerOps.containerAgentOf(access);
  const owner = AccountSql.select(context.sql);
  if (
    !Claude.containersOn(context.env.AGENT_CONTAINERS) ||
    owner === undefined ||
    owner.revokedAt !== null ||
    owner.retiredAt !== null ||
    !Claude.runsOnToken(context.env.CLAUDE_LOGIN_ACCOUNT, owner.accountId)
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
  return ends.remoteControl &&
    ends.revokedAt === null &&
    ends.retiredAt === null &&
    ends.stoppedAt === null
    ? agentId
    : undefined;
}

/**
 * The row as it stands after `seed`: seeded afresh when there's none, or when CLAUDE_LOGIN changed since (a new
 * generation, and nobody holding it). The boots given the pair stay given, so a re-seed isn't given to them either.
 */
function seeded(
  row: Claude.LoginRow | undefined,
  accountId: number,
  seed: Claude.LoginSeed,
  now: number,
): Claude.LoginRow {
  if (row !== undefined && row.seed === seed.seed) return row;
  return {
    accountId,
    box: seed.box,
    expiresAt: seed.expiresAt,
    seed: seed.seed,
    generation: (row?.generation ?? 0) + 1,
    holder: null,
    holderAgent: null,
    leaseUntil: null,
    updatedAt: now,
  };
}

/** The row with the lease let go, if `holds` says the caller holds it. */
function letGo(
  row: Claude.LoginRow | undefined,
  holds: (row: Claude.LoginRow) => boolean,
  now: number,
): Claude.LoginRow | undefined {
  return row !== undefined && holds(row)
    ? {
        ...row,
        holder: null,
        holderAgent: null,
        leaseUntil: null,
        updatedAt: now,
      }
    : undefined;
}

/**
 * How long a boot given the pair is remembered after its last call. Every call bearing it (a renewal, a put, a
 * release, a refused ask) is one, and githostd renews each minute while it holds the lease, so a start that lives
 * for weeks under Remote Control is never given the pair twice. Only a start silent this long that then asks
 * again falls to the network block alone, which keeps the agent's own processes off login.internal.
 */
const BOOTS_KEPT_MS = 30 * 24 * 3_600_000;

/**
 * GET /claude-login: whether the sign-in is kept here and which agent holds its lease, for the account's own
 * people (the person itself, or an organization's member: its Tenant says, 1), as an agent's page shows it. A
 * lapsed lease is no holder. Nothing of the pair, and nothing for an agent or a connector's narrower ask.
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

/** The agent the claim names may no longer hold the sign-in: any lease one of its container starts held goes. */
function refuse(access: Account.ContextAccess, now: number): void {
  const { context } = access;
  const agentId = RunnerOps.containerAgentOf(access);
  const freed = letGo(
    ClaudeSql.selectLogin(context.sql, context.entity.accountId),
    (row) => row.holderAgent === agentId,
    now,
  );
  if (freed !== undefined) ClaudeSql.putLogin(context.sql, freed);
}

/** DELETE /claude-login/lease: the container start `boot` lets the lease go, if it's the one holding it. */
function release(
  access: Account.ContextAccess,
  boot: string,
  now: number,
): void {
  const { context } = access;
  const agentId = RunnerOps.containerAgentOf(access);
  ClaudeSql.touchBoot(context.sql, boot, now);
  const freed = letGo(
    ClaudeSql.selectLogin(context.sql, context.entity.accountId),
    (row) => row.holder === boot && row.holderAgent === agentId,
    now,
  );
  if (freed !== undefined) ClaudeSql.putLogin(context.sql, freed);
}

/**
 * POST /claude-login: the pair, for a container start that hasn't had it, and the lease. `held` while another
 * container start holds it, the same agent's included (until when, never who); `refused` when this agent may not
 * hold it, or this start was given it already.
 */
async function ask(
  access: Account.ContextAccess,
  body: Claude.LoginAsk,
  now: number,
): Promise<Claude.LoginGiven> {
  const agentId = await standing(access);
  const { context } = access;
  if (agentId === undefined) {
    refuse(access, now);
    return { kind: "refused" };
  }
  const { accountId } = context.entity;
  const row = seeded(
    ClaudeSql.selectLogin(context.sql, accountId),
    accountId,
    body.seed,
    now,
  );
  if (ClaudeSql.bootGiven(context.sql, body.boot, now - BOOTS_KEPT_MS)) {
    ClaudeSql.touchBoot(context.sql, body.boot, now);
    ClaudeSql.putLogin(context.sql, row);
    return { kind: "refused" };
  }
  // Any other start's lease, its own agent's included: two containers of one agent would rotate each other out.
  if (row.holder !== null && row.leaseUntil !== null && row.leaseUntil > now) {
    ClaudeSql.putLogin(context.sql, row);
    return { kind: "held", until: row.leaseUntil };
  }
  const until = now + Claude.LEASE_MS;
  ClaudeSql.insertBoot(context.sql, body.boot, now);
  ClaudeSql.putLogin(context.sql, {
    ...row,
    holder: body.boot,
    holderAgent: agentId,
    leaseUntil: until,
    updatedAt: now,
  });
  return { kind: "given", box: row.box, generation: row.generation, until };
}

/**
 * The container start `boot`, holding `generation`'s lease, still there: its lease renewed, and a refreshed pair kept
 * if `put` is later than the one kept. `lost` when it isn't that holder (a re-seed, or another start took the lapsed
 * lease, the same agent's included).
 */
async function hold(
  access: Account.ContextAccess,
  seed: Claude.LoginSeed,
  boot: string,
  generation: number,
  put: { readonly box: string; readonly expiresAt: number } | undefined,
  now: number,
): Promise<Claude.LoginHeld> {
  const agentId = await standing(access);
  const { context } = access;
  ClaudeSql.touchBoot(context.sql, boot, now);
  if (agentId === undefined) {
    refuse(access, now);
    return { kind: "refused" };
  }
  const { accountId } = context.entity;
  const before = ClaudeSql.selectLogin(context.sql, accountId);
  const row = seeded(before, accountId, seed, now);
  if (
    row.holder !== boot ||
    row.holderAgent !== agentId ||
    row.generation !== generation
  ) {
    if (row !== before) ClaudeSql.putLogin(context.sql, row);
    return { kind: "lost" };
  }
  const fresher =
    put !== undefined && put.expiresAt > row.expiresAt ? put : undefined;
  const until = now + Claude.LEASE_MS;
  ClaudeSql.putLogin(context.sql, {
    ...row,
    ...(fresher === undefined
      ? {}
      : { box: fresher.box, expiresAt: fresher.expiresAt }),
    leaseUntil: until,
    updatedAt: now,
  });
  return { kind: "held", until, kept: fresher !== undefined };
}

export { ask, hold, holding, release };
