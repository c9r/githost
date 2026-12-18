// The stop aspect's ops: who may stop an agent and who may undo it, and the stop as others are told
// it. Stopping and starting themselves are the session aspect's (session-ops.ts), which holds the
// session and its runner.
import type * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import { HttpError } from "@githost/lib/http-error";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as AgentsSql from "../agents/agents-sql.ts";
import * as DeputyOps from "../agents/deputy-ops.ts";
import * as SessionOps from "../session/session-ops.ts";
import type * as Stop from "./stop.ts";
import * as StopSql from "./stop-sql.ts";

const RANKS: readonly Stop.Rank[] = ["agent", "person", "owner"];

/**
 * Who the caller is to this agent, to stop or start it: an agent in its chain; its person owner; for
 * an organization's, an owner of it, or a person in the agent's chain while they're a member (its
 * Tenant says both, 1); or a site administrator (their own Account, 1). An organization's owner is
 * that first, even for an agent they made: their stop is the organization's. An agent of the
 * same owner outside its chain with agents: write (DeputyOps.deputyOf, 2) stops and starts it,
 * whatever its own grant holds (#105).
 * 404 for anyone else, the agent included, as if there were no such agent. Never on a fine-grained
 * token (rev-authority A1b).
 */
async function standingOf(
  access: Account.ContextAccess,
  act: "stop" | "start",
  now: number,
): Promise<Stop.Standing> {
  const { entity } = access.context;
  const principal = AccountOps.principalOf(access);
  if (
    entity.type !== "Bot" ||
    principal === undefined ||
    principal.id === entity.accountId
  )
    throw notFound();
  AccountOps.requireFullCredential(access);
  const { id, login } = principal;
  const chain = chainOf(access.context);
  if (principal.kind === "agent") {
    if (chain.includes(id)) return { id, login, rank: "agent" };
    const deputy = await DeputyOps.deputyOf(access, now);
    if (deputy === undefined) throw notFound();
    // Outside the chain, it's under every agent in it (compare): one of them lifts its stop.
    return { id, login, rank: "agent" };
  }
  if (id === entity.ownerId) return { id, login, rank: "person" };
  // A person's agent is headed by its owner; an organization's, by the person who made the first.
  if (chain.at(-1) !== entity.ownerId) {
    const org = await AccountOps.orgStandingOf(access, entity.ownerId, id);
    // A connector acts for a person, never as an owner.
    if (org.owner && principal.kind === "user")
      return { id, login, rank: "owner" };
    if (org.member && chain.includes(id)) return { id, login, rank: "person" };
  }
  if (await AccountOps.isSiteAdmin(access))
    return { id, login, rank: "person" };
  throw notFound();
}

/**
 * What each of `people` is to this agent, as standingOf would find them had they asked by hand, or
 * null for one who couldn't start it: an agent in its chain; its person owner; for an organization's,
 * an owner of it, or a member in the agent's chain (one call for them all). A site administrator
 * counts for nothing here: a mod borrows no one's administration. For a mod's start (startByMod).
 */
async function standingsOf(
  access: Account.ContextAccess,
  people: readonly {
    readonly id: number;
    readonly kind: "user" | "agent";
    readonly login: string;
  }[],
): Promise<(Stop.Standing | null)[]> {
  const { entity } = access.context;
  if (entity.type !== "Bot") return people.map(() => null);
  const chain = chainOf(access.context);
  const orgOwned = chain.at(-1) !== entity.ownerId;
  const asked = orgOwned
    ? people.filter((p) => p.kind === "user" && p.id !== entity.ownerId)
    : [];
  const org = await AccountOps.orgStandingsOf(
    access,
    entity.ownerId,
    asked.map((p) => p.id),
  );
  return people.map(({ id, kind, login }): Stop.Standing | null => {
    if (id === entity.accountId) return null;
    if (kind === "agent")
      return chain.includes(id) ? { id, login, rank: "agent" } : null;
    if (id === entity.ownerId) return { id, login, rank: "person" };
    if (orgOwned && org.owners.has(id)) return { id, login, rank: "owner" };
    if (orgOwned && org.members.has(id) && chain.includes(id))
      return { id, login, rank: "person" };
    return null;
  });
}

const notFound = (): HttpError =>
  new HttpError({ status: 404, message: "Not Found" });

function chainOf(context: Account.Context): readonly number[] {
  return (
    AgentsSql.selectTree(context.sql, context.entity.accountId)?.chain ?? []
  );
}

/** The agent's stop, if one stands. */
function markOf(context: Account.Context): Stop.Mark | undefined {
  return StopSql.selectMark(context.sql, context.entity.accountId);
}

/** The stop as whoever stops it is answered, and its page has it: with why. */
function saidOf(context: Account.Context): Stop.Said | null {
  const mark = markOf(context);
  return mark === undefined
    ? null
    : { at: mark.at, by: mark.by.login, why: mark.why };
}

/** The stop as the agent's seal is told it. */
function factOf(context: Account.Context): Stop.Fact | null {
  const mark = markOf(context);
  return mark === undefined ? null : { at: mark.at, by: mark.by.login };
}

/** The stop as its home Tenant is told it (account/grant): with why, which the owner's listing shows. */
function homeFactOf(context: Account.Context): Stop.Said | null {
  const mark = markOf(context);
  return mark === undefined
    ? null
    : { at: mark.at, by: mark.by.login, why: mark.why };
}

/**
 * How `who` compares with whoever made the stop: above 0 over them, 0 level, below 0 under. Between
 * two agents, the higher in the chain; one no longer in it is under every other.
 */
function compare(
  context: Account.Context,
  who: Stop.Standing,
  by: Stop.Standing,
): number {
  const ranked = RANKS.indexOf(who.rank) - RANKS.indexOf(by.rank);
  if (ranked !== 0 || who.rank !== "agent" || who.id === by.id) return ranked;
  const chain = chainOf(context);
  return chain.indexOf(who.id) - chain.indexOf(by.id);
}

/**
 * Stop the agent for `who`, saying `why`, over a stop by someone under them; one by anyone else stands as it is,
 * so stopping again changes nothing and takes no one's stop from them. True when it changed. Call it
 * in the transaction that raises the grant version.
 */
function putStop(
  context: Account.Context,
  who: Stop.Standing,
  why: string,
  now: number,
): boolean {
  const held = markOf(context);
  if (held !== undefined && compare(context, who, held.by) <= 0) return false;
  const mark = { at: now, by: who, why };
  StopSql.putMark(context.sql, context.entity.accountId, mark);
  auditStop(context, held ?? null, mark);
  SessionOps.relist(context);
  return true;
}

/**
 * Lift the stop that stands, from a start (`sessionId`, the session it starts) or a lift (''). True
 * when one stood. Call it under an act (AuditActs), in the transaction that raises the grant version.
 */
function lift(context: Account.Context, sessionId: string): boolean {
  const held = markOf(context);
  const lifted = StopSql.liftMark(
    context.sql,
    context.entity.accountId,
    sessionId,
  );
  if (lifted && held !== undefined) auditStop(context, held, null);
  if (lifted) SessionOps.relist(context);
  return lifted;
}

/**
 * Put back the stop the start of `sessionId` lifted, its start undone. False when it lifted none, or
 * one came since. Call it under an act.
 */
function restore(context: Account.Context, sessionId: string): boolean {
  const restored = StopSql.restoreMark(
    context.sql,
    context.entity.accountId,
    sessionId,
  );
  const mark = restored ? markOf(context) : undefined;
  if (mark !== undefined) auditStop(context, null, mark);
  if (restored) SessionOps.relist(context);
  return restored;
}

/**
 * The stop as the audit log has it (@githost/lib/audit): when, by whose id, as what. Never the why,
 * which is free text, nor a login, which is a name.
 */
function auditStop(
  context: Account.Context,
  before: Stop.Mark | null,
  after: Stop.Mark | null,
): void {
  const state = (m: Stop.Mark | null): Audit.State | null =>
    m === null ? null : { at: m.at, by: m.by.id, rank: m.by.rank };
  const agent = context.entity.accountId;
  AuditSql.entry(context.sql, {
    what: "stop",
    who: { kind: "account", id: agent },
    on: { kind: "agent", id: agent },
    before: state(before),
    after: state(after),
  });
}

/**
 * The agent is being retired by `who` while its session runs: it's stopped too, so all it can still
 * do is save its work. A stop that stands already is kept. Nobody lifts it: it's retired for good.
 */
function putRetired(
  context: Account.Context,
  who: { readonly id: number; readonly login: string },
  now: number,
): void {
  if (markOf(context) !== undefined) return;
  StopSql.putMark(context.sql, context.entity.accountId, {
    at: now,
    by: { id: who.id, login: who.login, rank: "person" },
    why: "retired",
  });
  SessionOps.relist(context);
}

/**
 * `who` may undo the stop that stands: whoever made it, someone level with them, or someone above.
 * So a person's is undone only by a person, an organization owner's only by one, and an agent's by
 * it, by one above it or by a person. 403 `stopped` otherwise, naming who stopped it and who can.
 */
function requireMayLift(
  context: Account.Context,
  who: Stop.Standing,
  mark: Stop.Mark,
): void {
  if (compare(context, who, mark.by) >= 0) return;
  throw new HttpError({
    status: 403,
    type: "stopped",
    message:
      mark.by.login +
      " stopped " +
      context.entity.login +
      ", so only " +
      {
        owner: "an owner of its organization",
        person: "a person who may run it",
        agent: mark.by.login + ", an agent above it or a person",
      }[mark.by.rank] +
      " can start it again",
  });
}

/**
 * A start asked for when the stop was `before`: refused when another came since, which it doesn't
 * undo (409 `stopped-meanwhile`).
 */
function requireSameStop(
  context: Account.Context,
  before: Stop.Mark | undefined,
): void {
  const now = markOf(context);
  if (
    now !== undefined &&
    (now.at !== before?.at || now.by.id !== before.by.id)
  )
    throw new HttpError({
      status: 409,
      type: "stopped-meanwhile",
      message:
        now.by.login + " stopped it while it was starting: start it again",
    });
}

export {
  factOf,
  homeFactOf,
  lift,
  markOf,
  putRetired,
  putStop,
  requireMayLift,
  requireSameStop,
  restore,
  saidOf,
  standingOf,
  standingsOf,
};
