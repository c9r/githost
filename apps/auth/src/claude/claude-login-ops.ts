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
import { HttpError } from "@githost/lib/http-error";
import type * as Account from "../account/account.ts";
import * as AccountSql from "../account/account-sql.ts";
import * as AgentsSql from "../agents/agents-sql.ts";
import * as RunnerOps from "../runner/runner-ops.ts";
import * as RunnerSql from "../runner/runner-sql.ts";
import * as SessionClient from "../session/session-client.ts";
import { signService } from "../sign.ts";
import * as Claude from "./claude.ts";
import * as ClaudeSql from "./claude-sql.ts";

/** A sealed box, at most, in characters: a pair is a few hundred bytes, and a box base64url's a little more. */
const MAX_BOX = 16_384;

const contract = (message: string): HttpError =>
  new HttpError({ status: 400, type: "contract", message });

const isTime = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0;

const isBox = (v: unknown): v is string =>
  typeof v === "string" && v !== "" && v.length <= MAX_BOX;

/** The seed every login call carries: {seed: sha256 hex, box, expiresAt}. */
function seedOf(v: unknown): Claude.LoginSeed {
  const part = (name: string): unknown => Reflect.get(Object(v), name);
  const [seed, box, expiresAt] = [part("seed"), part("box"), part("expiresAt")];
  if (
    typeof seed !== "string" ||
    !/^[0-9a-f]{64}$/.test(seed) ||
    !isBox(box) ||
    !isTime(expiresAt)
  )
    throw contract("seed: {seed, box, expiresAt}, CLAUDE_LOGIN as the engine sealed it");
  return { seed, box, expiresAt };
}

const generationOf = (v: unknown): number => {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 1)
    throw contract("generation: the lease's, as the pair was given");
  return v;
};

/** POST /claude-login's body: {seed, boot}. */
function parseAsk(body: unknown): Claude.LoginAsk {
  const boot: unknown = Reflect.get(Object(body), "boot");
  if (typeof boot !== "string" || !/^[0-9a-f-]{36}$/.test(boot))
    throw contract("boot: the container start's id");
  return { seed: seedOf(Reflect.get(Object(body), "seed")), boot };
}

/** PUT /claude-login's body: {seed, generation, box, expiresAt}. */
function parsePut(body: unknown): Claude.LoginPut {
  const part = (name: string): unknown => Reflect.get(Object(body), name);
  const [box, expiresAt] = [part("box"), part("expiresAt")];
  if (!isBox(box) || !isTime(expiresAt))
    throw contract("{box, expiresAt}: the refreshed pair, sealed, and when it expires");
  return {
    seed: seedOf(part("seed")),
    generation: generationOf(part("generation")),
    box,
    expiresAt,
  };
}

/** POST /claude-login/lease's body: {seed, generation}. */
function parseRenew(body: unknown): Claude.LoginRenew {
  return {
    seed: seedOf(Reflect.get(Object(body), "seed")),
    generation: generationOf(Reflect.get(Object(body), "generation")),
  };
}

/**
 * The agent the engine's claim names, if it may hold the sign-in now: the account's own, live, with a container
 * runner, not stopped or retired, and opted in by its owner, read at the agent (1). Undefined otherwise.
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
 * generation, and nobody holding it). The boot last given the pair stays, so a re-seed isn't given to it either.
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
    givenBoot: row?.givenBoot ?? null,
    holder: null,
    leaseUntil: null,
    updatedAt: now,
  };
}

/** The row with `agentId`'s lease let go, if it held it: what a refusal leaves. */
function letGo(
  row: Claude.LoginRow | undefined,
  agentId: number,
  now: number,
): Claude.LoginRow | undefined {
  return row !== undefined && row.holder === agentId
    ? { ...row, holder: null, leaseUntil: null, updatedAt: now }
    : undefined;
}

/**
 * The agent the claim names lets go of any lease it held: because it may no longer hold the sign-in, or because
 * its session ended (DELETE /claude-login/lease).
 */
function refuse(access: Account.ContextAccess, now: number): void {
  const { context } = access;
  const agentId = RunnerOps.containerAgentOf(access);
  const freed = letGo(
    ClaudeSql.selectLogin(context.sql, context.entity.accountId),
    agentId,
    now,
  );
  if (freed !== undefined) ClaudeSql.putLogin(context.sql, freed);
}

/**
 * POST /claude-login: the pair, for a container start that hasn't had it, and the lease. `held` when another agent
 * holds it (until when, never who); `refused` when this agent may not hold it, or its boot was given it already.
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
  if (row.givenBoot === body.boot) {
    ClaudeSql.putLogin(context.sql, row);
    return { kind: "refused" };
  }
  if (
    row.holder !== null &&
    row.holder !== agentId &&
    row.leaseUntil !== null &&
    row.leaseUntil > now
  ) {
    ClaudeSql.putLogin(context.sql, row);
    return { kind: "held", until: row.leaseUntil };
  }
  const until = now + Claude.LEASE_MS;
  ClaudeSql.putLogin(context.sql, {
    ...row,
    givenBoot: body.boot,
    holder: agentId,
    leaseUntil: until,
    updatedAt: now,
  });
  return { kind: "given", box: row.box, generation: row.generation, until };
}

/**
 * The holder of `generation`, still there: its lease renewed, and a refreshed pair kept if `put` is later than the
 * one kept. `lost` when it isn't the holder of that generation (a re-seed, or another agent took the lapsed lease).
 */
async function hold(
  access: Account.ContextAccess,
  seed: Claude.LoginSeed,
  generation: number,
  put: { readonly box: string; readonly expiresAt: number } | undefined,
  now: number,
): Promise<Claude.LoginHeld> {
  const agentId = await standing(access);
  const { context } = access;
  if (agentId === undefined) {
    refuse(access, now);
    return { kind: "refused" };
  }
  const { accountId } = context.entity;
  const before = ClaudeSql.selectLogin(context.sql, accountId);
  const row = seeded(before, accountId, seed, now);
  if (row.holder !== agentId || row.generation !== generation) {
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

export {
  ask,
  hold,
  parseAsk,
  parsePut,
  parseRenew,
  refuse as release,
};
