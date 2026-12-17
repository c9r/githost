// The owner's claude.ai sign-in, kept for the one opted-in agent container that holds it under Remote Control
// (program projects/keys/notebooks/claude-login.md). Remote Control won't go through the engine's door, so an
// opted-in session's Claude Code holds a real OAuth pair; this keeps that pair, sealed to the engine, and gives it
// to one holder at a time.
//
// - Set by a person, in githost: PUT /claude-login/seed, by a site administrator who is the account or an owner of its
//   organization (a subscriber's sign-in, kept only for an instance's own administrators, as a setup-token is). It's
//   sealed to the engine (context `claude-login a<id>`) here at once, and only the box is kept: nothing in auth, and
//   nothing exported or backed up from it, holds the sign-in. Each one set bumps the generation; DELETE forgets it.
// - Who holds it: only the engine's claim for a container (`container`, for one agent), and only while that agent is
//   the account's own, live, has a container runner, isn't stopped or retired, and has Remote Control on, turned on
//   by the person who set the login (setBy, by account id). That standing is read at the agent on every call (GET
//   /session/ends, 1), so a stop or a turn-off cuts the holder at its next renewal, and its lease is let go then.
// - The lease: one holder, so two containers never rotate each other's refresh token out. It lasts LEASE_MS and
//   githostd renews it each minute; another agent asking meanwhile hears only until when. POST gives the pair once
//   per container start (the engine's boot id), never again. A login set while a start holds the lease goes to that
//   start alone, once, as `reseeded` on its next renewal or PUT, in the same transaction that records it; its old
//   generation's PUT is never kept, so the old chain can't come back. A start asking again for a generation it was
//   given is a second taker in its container: the lease is let go and it's audited.
//
// Interleaving: the one await on a container's call is the agent's standing. The row is read after it, and each
// write follows in the same synchronous stretch. A person's set awaits who they are and the seal, then reads and
// writes together.
import * as AuditSql from "@githost/lib/audit-sql";
import { HttpError } from "@githost/lib/http-error";
import { canSeal, sealBox } from "@githost/lib/sealed-box";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as AccountSql from "../account/account-sql.ts";
import * as AuditActs from "../audit/audit-acts.ts";
import * as AgentsSql from "../agents/agents-sql.ts";
import * as RunnerOps from "../runner/runner-ops.ts";
import * as RunnerSql from "../runner/runner-sql.ts";
import * as SessionClient from "../session/session-client.ts";
import { signService } from "../sign.ts";
import * as Claude from "./claude.ts";
import * as ClaudeSql from "./claude-sql.ts";

/** The agent the engine's claim names, and who turned its Remote Control on. */
interface Standing {
  readonly agentId: number;
  readonly by: number;
}

/**
 * The agent the engine's claim names, if it may hold a sign-in now: the account's own, live, with a container
 * runner, not stopped or retired, and its Remote Control on, with who turned it on (read at the agent, 1). Whether
 * that's the person who set the login is the caller's to check against the row, read after this. Undefined otherwise.
 */
async function standing(
  access: Account.ContextAccess,
): Promise<Standing | undefined> {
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
  return ends.remoteControlBy !== null &&
    ends.revokedAt === null &&
    ends.retiredAt === null &&
    ends.stoppedAt === null
    ? { agentId, by: ends.remoteControlBy }
    : undefined;
}

/** The row, if the agent standing may hold it: its Remote Control turned on by the person who set it. */
function heldFor(
  row: Claude.LoginRow | undefined,
  stands: Standing,
): Claude.LoginRow | undefined {
  return row !== undefined && row.setBy === stands.by ? row : undefined;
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

/** Most characters a login set by a person may be: `.credentials.json` is a few hundred bytes. */
const MAX_LOGIN = 16_384;

const invalidLogin = (): HttpError =>
  new HttpError({
    status: 422,
    type: "invalid",
    message:
      "login: Claude Code's .credentials.json, or its claudeAiOauth: {accessToken, refreshToken, expiresAt}",
  });

/**
 * `claudeAiOauth` from what a person pasted: `.credentials.json`'s text or object, or the `claudeAiOauth` in it, kept
 * whole as Claude Code has it. A refusal never repeats what was sent.
 */
function pairOf(login: unknown): Readonly<Record<string, unknown>> {
  let v: unknown = login;
  if (typeof v === "string") {
    if (v.length > MAX_LOGIN) throw invalidLogin();
    try {
      v = JSON.parse(v);
    } catch {
      throw invalidLogin();
    }
  }
  if (typeof v !== "object" || v === null || Array.isArray(v))
    throw invalidLogin();
  const inner: unknown = Reflect.get(v, "claudeAiOauth");
  const pair: unknown = inner === undefined ? v : inner;
  if (typeof pair !== "object" || pair === null || Array.isArray(pair))
    throw invalidLogin();
  const accessToken: unknown = Reflect.get(pair, "accessToken");
  const refreshToken: unknown = Reflect.get(pair, "refreshToken");
  const expiresAt: unknown = Reflect.get(pair, "expiresAt");
  if (
    typeof accessToken !== "string" ||
    accessToken === "" ||
    typeof refreshToken !== "string" ||
    refreshToken === "" ||
    typeof expiresAt !== "number" ||
    !Number.isSafeInteger(expiresAt) ||
    expiresAt <= 0
  )
    throw invalidLogin();
  const kept = Object.fromEntries(Object.entries(pair));
  if (JSON.stringify(kept).length > MAX_LOGIN) throw invalidLogin();
  return kept;
}

/**
 * PUT /claude-login/seed: the sign-in its person sets, sealed to the engine at once, in place of the one before. Only a
 * site administrator who is the account itself, or an owner of its organization, on a full credential (RunnerOps
 * requireRole owner, 1 at an organization; isSiteAdmin, 1). A new generation: the start holding the lease is given it
 * once at its next call, and Remote Control runs on it only for agents this person turned it on for. The answer, any
 * refusal and the audit entry never hold the login.
 */
async function setLogin(
  access: Account.ContextAccess,
  body: unknown,
  now: number,
): Promise<Claude.LoginSet> {
  const { context } = access;
  const by = await RunnerOps.requireRole(access, "owner");
  if (!(await AccountOps.isSiteAdmin(access)))
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message:
        "Only this githost's administrators keep a Claude subscription's sign-in, their own, for their own agents",
    });
  const { env } = context;
  if (
    !Claude.containersOn(env.AGENT_CONTAINERS) ||
    !canSeal(env.CLAUDE_PUBLIC_KEYS)
  )
    throw new HttpError({
      status: 501,
      type: "no-containers",
      message:
        "This githost doesn't run agents in its own containers, so it keeps no Claude sign-in",
    });
  const pair = pairOf(Reflect.get(Object(body), "login"));
  const expiresAt = Number(Reflect.get(pair, "expiresAt"));
  const { accountId } = context.entity;
  const box = await sealBox(
    env.CLAUDE_PUBLIC_KEYS,
    Claude.loginContext(accountId),
    JSON.stringify(pair),
  );
  RunnerOps.requireLiveOwner(context);
  return AuditActs.byCaller(access, now, () => {
    const before = ClaudeSql.selectLogin(context.sql, accountId);
    const generation = (before?.generation ?? 0) + 1;
    // The lease stays with its holder, who is given this generation once (hold), so a live session goes on.
    ClaudeSql.putLogin(context.sql, {
      accountId,
      box,
      expiresAt,
      generation,
      setBy: by,
      setAt: now,
      holder: before?.holder ?? null,
      holderAgent: before?.holderAgent ?? null,
      leaseUntil: before?.leaseUntil ?? null,
      updatedAt: now,
    });
    AuditSql.entry(context.sql, {
      what: "claude-login",
      who: { kind: "account", id: by },
      on: { kind: "account", id: accountId },
      before: before === undefined ? null : { generation: before.generation },
      after: { generation },
    });
    return { setBy: by, setAt: now, generation };
  });
}

/**
 * DELETE /claude-login/seed: forget the sign-in. The start holding the lease hears `gone` at its next call and ends its
 * session. The person itself or an owner of its organization (forgetting keeps nothing, so no administrator is
 * needed). None kept is the same end, so it's no error.
 */
async function forgetLogin(
  access: Account.ContextAccess,
  now: number,
): Promise<void> {
  const { context } = access;
  const by = await RunnerOps.requireRole(access, "owner");
  const { accountId } = context.entity;
  AuditActs.byCaller(access, now, () => {
    const before = ClaudeSql.selectLogin(context.sql, accountId);
    if (before === undefined) return;
    ClaudeSql.deleteLogin(context.sql, accountId);
    AuditSql.entry(context.sql, {
      what: "claude-login",
      who: { kind: "account", id: by },
      on: { kind: "account", id: accountId },
      before: { generation: before.generation },
      after: null,
    });
  });
}

/**
 * GET /claude-login: whether a sign-in is kept here, who set it and when, its generation, and which agent holds its
 * lease, for the account's own people (the person itself, or an organization's member: its Tenant says, 1), as an
 * agent's page shows it. A lapsed lease is no holder. Nothing of the pair, and nothing for an agent or a connector.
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
    setBy: row.setBy,
    setAt: row.setAt,
    generation: row.generation,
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
 * POST /claude-login: the pair, for a container start that has never been given one, and the lease. `held` while
 * another container start holds it, the same agent's included (until when, never who); `refused` when this agent may
 * not hold it, no sign-in is kept, or this start was given one already, whatever generation and whatever it says.
 */
async function ask(
  access: Account.ContextAccess,
  body: Claude.LoginAsk,
  now: number,
): Promise<Claude.LoginGiven> {
  const stands = await standing(access);
  const { context } = access;
  const row =
    stands === undefined
      ? undefined
      : heldFor(
          ClaudeSql.selectLogin(context.sql, context.entity.accountId),
          stands,
        );
  if (stands === undefined || row === undefined) {
    refuse(access, now);
    return { kind: "refused" };
  }
  ClaudeSql.forgetBoots(context.sql, now - BOOTS_KEPT_MS);
  if (ClaudeSql.bootGiven(context.sql, body.boot, undefined)) {
    ClaudeSql.touchBoot(context.sql, body.boot, now);
    return { kind: "refused" };
  }
  // Any other start's lease, its own agent's included: two containers of one agent would rotate each other out.
  if (row.holder !== null && row.leaseUntil !== null && row.leaseUntil > now)
    return { kind: "held", until: row.leaseUntil };
  const until = now + Claude.LEASE_MS;
  context.storage.transactionSync(() => {
    ClaudeSql.insertBoot(context.sql, body.boot, row.generation, now);
    ClaudeSql.putLogin(context.sql, {
      ...row,
      holder: body.boot,
      holderAgent: stands.agentId,
      leaseUntil: until,
      updatedAt: now,
    });
  });
  return { kind: "given", box: row.box, generation: row.generation, until };
}

/**
 * The container start `boot`, holding the lease of `generation`, still there: its lease renewed, and a refreshed pair
 * kept if `put` is later than the one kept.
 * - Its generation older than the row's (a person set a new login): the new one, once, as `reseeded`, recorded in the
 *   same stretch; its PUT of the old chain isn't kept.
 * - The same start asking again for a generation it was given: someone else in its container took it. `lost`, the
 *   lease let go, and audited, so the session ends and its person sets another.
 * - `lost` too when it isn't the holder (another start took the lapsed lease, the same agent's included); `gone`
 *   when no sign-in is kept; `refused` when this agent may no longer hold it, which lets its lease go.
 */
async function hold(
  access: Account.ContextAccess,
  boot: string,
  generation: number,
  put: { readonly box: string; readonly expiresAt: number } | undefined,
  now: number,
): Promise<Claude.LoginHeld> {
  const stands = await standing(access);
  const { context } = access;
  ClaudeSql.touchBoot(context.sql, boot, now);
  if (stands === undefined) {
    refuse(access, now);
    return { kind: "refused" };
  }
  const kept = ClaudeSql.selectLogin(context.sql, context.entity.accountId);
  if (kept === undefined) return { kind: "gone" };
  const row = heldFor(kept, stands);
  if (row === undefined) {
    refuse(access, now);
    return { kind: "refused" };
  }
  if (
    row.holder !== boot ||
    row.holderAgent !== stands.agentId ||
    generation > row.generation
  )
    return { kind: "lost" };
  const until = now + Claude.LEASE_MS;
  if (generation < row.generation) {
    ClaudeSql.forgetBoots(context.sql, now - BOOTS_KEPT_MS);
    if (ClaudeSql.bootGiven(context.sql, boot, row.generation)) {
      AuditActs.byCaller(access, now, () => {
        const freed = letGo(row, () => true, now);
        if (freed !== undefined) ClaudeSql.putLogin(context.sql, freed);
        AuditSql.entry(context.sql, {
          what: "claude-login",
          who: { kind: "account", id: stands.agentId },
          on: { kind: "account", id: row.accountId },
          before: null,
          after: { boot, generation: row.generation, again: true },
        });
      });
      return { kind: "lost" };
    }
    // Recorded with the lease in one transaction, so this start is given this generation once.
    context.storage.transactionSync(() => {
      ClaudeSql.insertBoot(context.sql, boot, row.generation, now);
      ClaudeSql.putLogin(context.sql, {
        ...row,
        leaseUntil: until,
        updatedAt: now,
      });
    });
    return {
      kind: "reseeded",
      box: row.box,
      generation: row.generation,
      until,
    };
  }
  const fresher =
    put !== undefined && put.expiresAt > row.expiresAt ? put : undefined;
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

export { ask, forgetLogin, hold, holding, release, setLogin };
