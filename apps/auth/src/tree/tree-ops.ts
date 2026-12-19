// The tree aspect's ops: revocation and its cascade, an agent's restore, and the creator's child
// records (design/account.md, "tree"; ported from the gateway's accounts/cascade.ts and Account's
// revokeAll, revokeTree and restore).
//
// A retirement (POST /retire, an agent only) ends its credentials for good and runs the same saga:
// its listing (the owner frees the name, after the directory's mark), then its children move up to
// its creator a page at a time (moveChild), then the
// repositories it owns go to its owner, a Tenant page at a time (design/account.md, Q3).
//
// A reassign (POST /tree/children/:id/reassign) hands one of this account's agents to another of
// them: a move of the child's creator, as a retirement's, written first as a TreeMove, then carried
// out from the same saga (movePage). A suspension moves no one (githost#71). A "passed" move, which a
// stop wrote before then, is still carried out the same way, so one written before that deploy
// finishes: that kind goes once a deploy without it has outlived the queue's retries.
//
// Whose budget a moved agent spends from is its own record, written as it's rechained
// (budget-money-ops.ts moveTo): money of its own goes with it, and with none it spends from its new
// maker's budget.
//
// A revoke ends the account's credentials at once (AccountOps.endAccount) and, for an agent, its
// grant version goes up and reaches its home Tenant (1) before the answer. What it owes the rest is
// the `tree/step` saga on this object's queue: the listing first (the owner's, for an agent; the
// directory's mark, for a person), then the children a page at a time, each child's own POST
// /revoke (which runs its own saga below it). So a subtree of any width stops in about its depth
// times one alarm hop, and no request or message makes more than a fixed number of calls.
import { reads } from "@githost/directory/d1";
import { isAgentId } from "@githost/directory/read";
import { setRevoked } from "@githost/directory/accounts";
import {
  ownedAlone,
  type OrgsWithoutOwner,
} from "@githost/directory/org-owners";
import { DIRECTORY_MIGRATIONS } from "@githost/directory/schema";
import * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import { MAX_CLAIMS_CHAIN } from "@githost/lib/claims";
import * as AuditActs from "../audit/audit-acts.ts";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as AccountSql from "../account/account-sql.ts";
import * as AgentsClient from "../agents/agents-client.ts";
import * as AgentsOps from "../agents/agents-ops.ts";
import * as DeputyOps from "../agents/deputy-ops.ts";
import * as AgentsSql from "../agents/agents-sql.ts";
import * as AccountClient from "../account/account-client.ts";
import * as InboxClient from "@githost/repo/inbox";
import * as RepoClient from "@githost/repo/repo-client";
import * as TenantClient from "@githost/repo/tenant";
import * as Agents from "../agents/agents.ts";
import * as BudgetOps from "../budget/budget-ops.ts";
import * as BudgetMoneyOps from "../budget/budget-money-ops.ts";
import * as CredentialOps from "../credential/credential-ops.ts";
import * as CredentialSql from "../credential/credential-sql.ts";
import type * as Credential from "../credential/credential.ts";
import * as SessionOps from "../session/session-ops.ts";
import { signService } from "../sign.ts";
import * as StopOps from "../stop/stop-ops.ts";
import * as StreamOps from "../stream/stream-ops.ts";
import * as TreeSql from "./tree-sql.ts";

/** Children revoked per tree/step: with the listing's call, its cost fits any invocation's budget. */
const CASCADE_PAGE = 8;
/**
 * Children moved per tree/step, up on a retirement or by a TreeMove: each is three calls (moveChild).
 */
const MOVE_PAGE = 2;
/** Children told a new chain, or a narrower grant, per tree/step: one call each. */
const RECHAIN_PAGE = 8;
/** Repositories handed back per tree/step, after the Tenant's page (1). */
const HAND_PAGE = 7;
/**
 * Open items read per tree/step from a retired agent's Inbox (1), then one Repo visit per repository
 * among them: at most this many.
 */
const WORK_PAGE = 7;
/**
 * Failed steps in a row after which a repository whose hand-back still fails is passed over, so a
 * retirement settles (about 25 minutes of backoff): its work there stays where it was, logged.
 */
const WORK_GIVE_UP_AFTER = 12;
/**
 * What one tree/step may call: the listing and a retired agent's Inbox (2) and one page of work, whichever runs: a revoke's
 * children (CASCADE_PAGE), pending moves (4 × MOVE_PAGE), a retirement's
 * return and children (1 + 3 × MOVE_PAGE), its repositories (1 + HAND_PAGE) or its work (1 + WORK_PAGE), or children
 * told a new chain or a narrower grant (RECHAIN_PAGE).
 */
const STEP_COST =
  2 +
  Math.max(
    CASCADE_PAGE,
    4 * MOVE_PAGE,
    1 + 3 * MOVE_PAGE,
    1 + HAND_PAGE,
    1 + WORK_PAGE,
    RECHAIN_PAGE,
  );
/** A failed step tries again after this, doubling up to the cap. */
const RETRY_BASE_MS = 2_000;
const RETRY_CAP_MS = 5 * 60_000;

/** A restored agent's new token, shown once. */
const RESTORED_TOKEN: Credential.TokenCreateBody = {
  name: "restored",
  full: true,
  permissions: {},
  repositories: "all",
  refs: null,
  paths: null,
  agentsOrg: null,
  // An agent's: until it's revoked, or the token that restores it ends.
  expires: { kind: "default" },
};

const forbidden = (message: string): HttpError =>
  new HttpError({ status: 403, type: "forbidden", message });

/** The service claim's account it acts for, when auth signed it for `purpose`; else undefined. */
function actingFor(
  access: Account.ContextAccess,
  purpose: string,
): number | undefined {
  const { caller } = access;
  if (
    caller.kind !== "claims" ||
    caller.opened.iss !== "auth" ||
    caller.opened.claims.kind !== "service" ||
    caller.opened.claims.purpose !== purpose ||
    caller.opened.claims.acting.kind !== "for"
  )
    return undefined;
  return caller.opened.claims.acting.id;
}

/**
 * Who may revoke this account: an agent's person owner, an owner of its organization (its Tenant,
 * 1), or a site administrator (asked of their own Account, 1), each asked only when nothing nearer
 * settles it; or, in a cascade, auth acting for the
 * agent's creator. Never a session's principal: a revoke outlasts it. An organization's owner may
 * also use their token that manages its agents, for an agent in its reach: the cascade then takes
 * the agents it made whatever their grants, since a revoke that left them running would contain
 * nothing, and an owner restores what it stopped. True when it's a site administrator's rank:
 * admitted as one, or a cascade from an account one revoked ("cascade-admin"). Nothing is awaited
 * after the reach check, so the caller's writes meet the grant it judged.
 */
async function requireRevoker(access: Account.ContextAccess): Promise<boolean> {
  const { entity, sql } = access.context;
  const owner = actingFor(access, "cascade");
  const admin = actingFor(access, "cascade-admin");
  const parent = owner ?? admin;
  if (parent !== undefined) {
    const tree = AgentsSql.selectTree(sql, entity.accountId);
    if (entity.type === "Bot" && tree?.creatorId === parent)
      return admin !== undefined;
    throw forbidden("A cascade revokes only the agents its account made");
  }
  AccountOps.requireNotSession(access);
  if (entity.type === "Bot") {
    const within = AccountOps.agentsTokenOf(access, entity.ownerId);
    if (within !== undefined) {
      if (!(await AccountOps.isOrgOwner(access)))
        throw forbidden("Only an owner of the organization manages its agents");
      AgentsOps.requireInReach(access.context, within);
      return false;
    }
  }
  AccountOps.requireFullCredential(access);
  if (AccountOps.isPersonOwner(access)) return false;
  if (await AccountOps.isOrgOwner(access)) return false;
  if (await AccountOps.isSiteAdmin(access)) return true;
  throw forbidden(
    "Only an agent's owner or a site administrator revokes an account",
  );
}

/** Queue the saga's next step unless one is queued; in the caller's transaction. */
function queueStep(context: Account.Context, scheduled: number): void {
  const state = TreeSql.selectState(context.sql);
  if (state.queued) return;
  TreeSql.setQueued(context.sql, true, state.attempt);
  QueueSql.enqueue(
    context.sql,
    { type: "tree/step" },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled },
  );
}

/**
 * POST /revoke: this account's credentials end, it stays revoked until a restore, and everything
 * below it follows (the tree/step saga). An agent's session is stopped on its runner, from its own
 * queue; its token ended here, so what it hadn't pushed stays in its folder there. Its home is told
 * it was revoked, which also cuts off what a retired one was left to finish. Repeating it changes
 * nothing but makes sure the saga runs.
 */
async function revoke(
  access: Account.ContextAccess,
  now: number,
): Promise<Agents.Revoked> {
  const admin = await requireRevoker(access);
  const { context } = access;
  const already = context.entity.revokedAt;
  const revokedAt = already ?? now;
  const actor = AuditActs.actorOf(access);
  const bumped = AuditActs.act(context, { actor, now, admin }, () => {
    let bumped = false;
    // An administrator's revoke outranks an owner's, before or after it; an owner's never lowers it.
    if (admin) TreeSql.setRevokedByAdmin(context.sql, true);
    if (already === null) {
      AccountOps.endAccountIn(context, { revokedAt }, now);
      if (context.entity.type === "Bot") {
        SessionOps.stopEnded(context, enderOf(access), now);
        StreamOps.record(
          context,
          { type: "account/revoked", accountId: context.entity.accountId },
          now,
        );
      }
      // An agent's seals from before are refused at repo from here (grant-stale).
      bumped = AgentsOps.bumpGrantVersion(context, now);
      TreeSql.markListed(context.sql, now);
    }
    TreeSql.startCascade(context.sql, now);
    queueStep(context, now);
    return bumped;
  });
  if (bumped)
    await AgentsOps.deliverGrantChange(access, "The agent is revoked");
  // The listing hears before this answers (1), so the owner's list read next shows it revoked;
  // tree/step tells it again after a failure.
  if (already === null) await tellListedNow(context, access.rid);
  return {
    accountId: context.entity.accountId,
    revokedAt,
    withoutOwner: await leftWithoutOwner(context),
  };
}

/**
 * The organizations a person's revoke leaves with nobody to run them (the directory 1), after their
 * mark is there, so of two owners revoked at once at least one answer says it. The revoke stands
 * whatever this finds: a read that fails says only that the answer isn't complete.
 */
async function leftWithoutOwner(
  context: Account.Context,
): Promise<OrgsWithoutOwner | null> {
  const { entity, env } = context;
  if (entity.type !== "User") return null;
  try {
    return await ownedAlone(reads(env.directory), entity.accountId);
  } catch (error) {
    console.error("revoke: the organizations left", entity.accountId, error);
    return { organizations: [], more: false, complete: false };
  }
}

/**
 * Tell the listing of this account's mark now, from the request that set it, rather than only from
 * its queue (tellListing: 1 for an account not retired). A retired one's listing also tells its Inbox
 * (2), so it's left to tree/step, as is a failure, which tree/step still owes.
 */
async function tellListedNow(
  context: Account.Context,
  rid: string,
): Promise<void> {
  const state = TreeSql.selectState(context.sql);
  if (!state.listedDirty || context.entity.retiredAt !== null) return;
  if (await tellListing(context, state.markAt, rid))
    TreeSql.clearListed(context.sql, state.markAt);
}

/** Who ends this account: the caller, or in a cascade the agent that made this one, by its id. */
function enderOf(access: Account.ContextAccess): {
  readonly id: number | undefined;
  readonly login: string | undefined;
} {
  const principal = AccountOps.principalOf(access);
  return {
    id:
      principal?.id ??
      actingFor(access, "cascade") ??
      actingFor(access, "cascade-admin"),
    login: principal?.login,
  };
}

/**
 * Who may restore an agent: who may revoke it, its person owner, an owner of its organization (its
 * Tenant, 1) or a site administrator (their own Account, 1), each asked only when nothing nearer
 * settles it. Not its chain: a restore undoes a revocation and hands back a new full token, so a
 * creator could otherwise undo its owner's revocation and hold the agent again. Never a session's
 * principal, nor a fine-grained token, which a full token outranks. A site administrator's
 * revocation only a site administrator undoes (403 outranked), as main.
 */
async function requireRestorer(access: Account.ContextAccess): Promise<void> {
  AccountOps.requireNotSession(access);
  AccountOps.requireFullCredential(access);
  if (TreeSql.selectState(access.context.sql).revokedByAdmin) {
    if (await AccountOps.isSiteAdmin(access)) return;
    throw outranked();
  }
  if (AccountOps.isPersonOwner(access)) return;
  if (await AccountOps.isOrgOwner(access)) return;
  if (await AccountOps.isSiteAdmin(access)) return;
  throw forbidden("Only an agent's owner or a site administrator restores it");
}

const outranked = (): HttpError =>
  new HttpError({
    status: 403,
    type: "outranked",
    message:
      "A site administrator revoked this agent: only a site administrator restores it",
  });

/** The agent is revoked, and not retired: 409 or 422 otherwise. */
function requireRevoked(entity: Account.Val): void {
  if (entity.retiredAt !== null)
    throw new HttpError({
      status: 422,
      type: "retired",
      message: "A retired agent stays retired",
    });
  if (entity.revokedAt === null)
    throw new HttpError({
      status: 409,
      type: "not-revoked",
      message: "This agent isn't revoked",
    });
}

/**
 * POST /restore: a revoked agent, that agent only, live again with a new token shown once. Its old
 * credentials stay ended; the agents below it stay revoked (each is restored on its own). A retired
 * agent stays retired. Its owner's listing is told by the saga; its grant version goes up and
 * reaches its home Tenant (1) before the answer, as any change to what its seals may do.
 */
async function restore(
  access: Account.ContextAccess,
  now: number,
): Promise<Agents.Restored> {
  const { context } = access;
  const agent = context.entity;
  if (agent.type !== "Bot")
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "Only an agent is restored; a person is restored by rotating",
    });
  const { revokedByAdmin } = TreeSql.selectState(context.sql);
  await requireRestorer(access);
  requireRevoked(context.entity);
  // Under the token that restores it (their Account, 1): it's about to be given the agent's.
  const principal = AccountOps.principalOf(access);
  const tokenId = AgentsOps.tokenUsed(access);
  if (principal?.kind === "user" && tokenId !== null)
    await AgentsOps.recordTokenAgent(
      access,
      principal.id,
      tokenId,
      agent.accountId,
    );
  const actor = AuditActs.actorOf(access);
  const bumped = AuditActs.act(context, { actor, now }, () => {
    // Again, in the stretch that writes: a retirement or an administrator's revoke may have landed
    // while this waited.
    requireRevoked(context.entity);
    if (!revokedByAdmin && TreeSql.selectState(context.sql).revokedByAdmin)
      throw outranked();
    context.entity = AccountOps.recordEnd(
      context,
      AccountSql.update(context.sql, {
        accountId: agent.accountId,
        revokedAt: null,
      }),
    );
    TreeSql.setRevokedByAdmin(context.sql, false);
    TreeSql.markListed(context.sql, now);
    queueStep(context, now);
    return AgentsOps.bumpGrantVersion(context, now);
  });
  const token = await CredentialOps.createToken(
    context,
    RESTORED_TOKEN,
    now,
    CredentialOps.giverOf(access),
    false,
  );
  if (bumped)
    await AgentsOps.deliverGrantChange(access, "The agent is restored");
  return { agent: { ...AgentsOps.selfKey(agent), revoked: false }, token };
}

/**
 * Who may retire an agent: its person owner, an account in its chain (its creator first), an owner
 * of its organization (its Tenant, 1), an agent of the organization outside the chain whose grant
 * covers this one's (DeputyOps, 2; 403 when it doesn't) or a site administrator (their own Account,
 * 1), each asked only when nothing nearer settles it. A session's
 * principal may: retiring ends things and mints nothing that outlasts the session, and an agent
 * retiring the helpers it made is the usual case.
 */
async function requireRetirer(
  access: Account.ContextAccess,
  now: number,
): Promise<void> {
  AccountOps.requireFullCredential(access);
  if (AccountOps.isPersonOwner(access)) return;
  const chain =
    AgentsSql.selectTree(access.context.sql, access.context.entity.accountId)
      ?.chain ?? [];
  if (await AccountOps.isChainMember(access, chain)) return;
  if (await AccountOps.isOrgOwner(access)) return;
  const deputy = await DeputyOps.deputyOf(access, now);
  if (deputy !== undefined) return;
  if (await AccountOps.isSiteAdmin(access)) return;
  throw forbidden(
    "Only an agent's owner, its chain or a site administrator retires it",
  );
}

/**
 * POST /retire: the agent ends for good. Its credentials end at once and its grant version goes up,
 * reaching its home Tenant (1) before the answer; the tree/step saga then frees its name, moves its
 * children up to its creator and hands its repositories to its owner. Its session is stopped on its
 * runner, from its own queue, and until that ends its session token may save its work and nothing else
 * (StopOps.putRetired). Repeating it changes nothing but makes sure the saga runs.
 */
async function retire(
  access: Account.ContextAccess,
  now: number,
): Promise<void> {
  const { context } = access;
  if (context.entity.type !== "Bot")
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "Only an agent is retired",
    });
  await requireRetirer(access, now);
  const already = context.entity.retiredAt;
  const retiredAt = already ?? now;
  const actor = AuditActs.actorOf(access);
  const bumped = AuditActs.act(context, { actor, now }, () => {
    let bumped = false;
    if (already === null) {
      AccountOps.endAccountIn(context, { retiredAt }, now);
      const by = AccountOps.principalOf(access);
      if (by !== undefined) TreeSql.setRetiredBy(context.sql, by.login);
      const ender = enderOf(access);
      // Its open session is retired on its runner, which reclaims its folder after; with none open,
      // its last session's runner is told to reclaim it.
      if (!SessionOps.stopEnded(context, ender, now))
        SessionOps.reclaimFolder(context, ender);
      else if (by !== undefined) StopOps.putRetired(context, by, now);
      // Its home stops listing it as its maker's. What its session may still save is judged by its
      // seal's chain, not by that list.
      StreamOps.record(
        context,
        { type: "account/retired", accountId: context.entity.accountId },
        now,
      );
      bumped = AgentsOps.bumpGrantVersion(context, now);
      BudgetMoneyOps.close(context, by?.id ?? null, now);
      TreeSql.markListed(context.sql, now);
    }
    TreeSql.startRetire(context.sql);
    queueStep(context, now);
    return bumped;
  });
  if (bumped)
    await AgentsOps.deliverGrantChange(access, "The agent is retired");
}

/** A move's audit entry at the child (@githost/lib/audit), under the act in force: its creator, by id. */
function auditMove(context: Account.Context, from: number, to: number): void {
  const agent = context.entity.accountId;
  AuditSql.entry(context.sql, {
    what: "creator",
    who: { kind: "account", id: agent },
    on: { kind: "agent", id: agent },
    before: { creator: from },
    after: { creator: to },
  });
}

/** Why a move followed, as the child's audit log says it: its creator's reassign, or its stop. */
const moveWhy = (move: Agents.RechainMove): Audit.Why =>
  move.kind === "reassigned" ? "reassigned" : "supervisor-stopped";

/**
 * POST /tree/rechain, at a child: its creator (auth acting for it) retired, handed it on or was
 * stopped (`move`), and the child moves to `to` with `chain`. Applied only while its creator is still
 * the caller; a repeat, once it's moved, changes nothing. Its owner's list learns the new creator from
 * the child's own saga. A `move` is written to its audit log in the same transaction, as part of the
 * act that moved it (the reassign's or the stop's, begun at its creator, which sent it). Moving up
 * to a person, it first asks whether the budget it spends from has a limit (1 call, and 1 for each
 * it's passed on to), since it never goes on without one for having moved.
 */
async function rechain(
  access: Account.ContextAccess,
  body: Agents.RechainBody,
  now: number,
): Promise<void> {
  const { context } = access;
  const from = actingFor(access, "tree");
  const moves = (): boolean => {
    const tree = AgentsSql.selectTree(context.sql, context.entity.accountId);
    if (from === undefined || tree === undefined)
      throw forbidden("Only auth moves an agent up its tree");
    // Moved already: `to` tells it any later chain itself, whatever the one that moved it says now.
    if (
      tree.creatorId === body.to &&
      (from !== body.to ||
        JSON.stringify(tree.chain) === JSON.stringify(body.chain))
    )
      return false;
    if (tree.creatorId !== from)
      throw forbidden("Only the agent's creator moves it up");
    return true;
  };
  if (!moves()) return;
  const limited =
    from !== body.to && !isAgentId(body.to)
      ? await BudgetMoneyOps.limitedNow(context, access.rid)
      : false;
  // After the await: as its tree stands now.
  if (!moves() || from === undefined) return;
  const { move } = body;
  const change = (): void => {
    AgentsSql.rechain(
      context.sql,
      context.entity.accountId,
      from,
      { creatorId: body.to, chain: body.chain },
      now,
    );
    if (from === body.to)
      BudgetMoneyOps.followChain(context, body.to, body.chain, now);
    else
      BudgetMoneyOps.moveTo(
        context,
        { creatorId: body.to, retired: move === undefined, limited },
        now,
      );
    // Its home's copy of the chain follows (queued: the move answers without waiting on it).
    StreamOps.record(
      context,
      {
        type: "account/chain",
        accountId: context.entity.accountId,
        chain: body.chain,
      },
      now,
    );
    StreamOps.scheduleDelivery(context, now, 0);
    if (move !== undefined) auditMove(context, move.from, body.to);
    TreeSql.markListed(context.sql, now);
    // Its own agents' chains follow, a page per step, and theirs from them.
    TreeSql.startRechain(context.sql);
    queueStep(context, now);
  };
  // A retirement's move writes nothing here: the retirement's own entries are at the retired agent.
  if (move === undefined) context.storage.transactionSync(change);
  else AuditActs.following(context, now, moveWhy(move), change, move.cause);
}

/** PUT /creator's body: the adopter's id, which must be the caller's. */
function parseCreator(body: unknown): Agents.CreatorBody {
  const creatorId = AccountOps.isRecord(body) ? body["creatorId"] : undefined;
  if (
    typeof creatorId !== "number" ||
    !Number.isSafeInteger(creatorId) ||
    creatorId <= 0
  )
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "creatorId: the adopter, who is the caller",
    });
  return { creatorId };
}

/**
 * PUT /creator: a person takes an agent back as its creator (main's adopt), typically an org's
 * agent whose creator left the org: its person owner, or an owner of its organization (its Tenant,
 * 1). Or an agent of the same owner with agents: write, not under it (DeputyOps.deputyOf, 2), takes
 * it as its own report (#105: the owner's limit, not the adopter's): its chain becomes the
 * adopter's, and once it's moved, the choice a person made for the adopter, if any, reaches it (1).
 * On a full credential; never a retired agent (409). The adopter records the child first (1),
 * so a revoke there always reaches it; then the agent's creator and chain become the adopter's
 * here, its owner's list and the directory hear (1) and its home on its own queue, and the old creator drops it (1, best
 * effort: once moved, a cascade from the old creator is refused here, since it's no longer the
 * creator). Its own agents' chains keep the creator they named. Money of its own goes with it; with
 * none it spends from the adopter's budget, and a person's adopting asks whether the one it spent from
 * has a limit (1, and 1 for each it's passed on to). Bound 6 for an agent.
 */
async function adopt(
  access: Account.ContextAccess,
  body: Agents.CreatorBody,
  now: number,
): Promise<Agents.Adopted> {
  const { context, rid } = access;
  const agent = context.entity;
  if (agent.type !== "Bot")
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not an agent",
    });
  AccountOps.requireNotSession(access);
  AccountOps.requireFullCredential(access);
  const principal = AccountOps.principalOf(access);
  if (principal === undefined)
    throw forbidden(
      "Its owner, an owner of the org that owns it, or another of its owner's agents with agents: write adopts an agent",
    );
  if (body.creatorId !== principal.id)
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "creatorId: an agent is adopted by the caller, for themself",
    });
  const byAgent = principal.kind === "agent";
  if (byAgent) {
    // Its creator already: asked again, nothing changes (below).
    const mine =
      AgentsSql.selectTree(context.sql, agent.accountId)?.creatorId ===
      principal.id;
    if (!mine && (await DeputyOps.deputyOf(access, now)) === undefined)
      throw forbidden(
        "An agent adopts only another of its owner's agents, not one above it, with agents: write",
      );
  } else if (
    principal.kind !== "user" ||
    (!AccountOps.isPersonOwner(access) &&
      !(await AccountOps.isOrgOwner(access)))
  )
    throw forbidden(
      "Only its owner, or an owner of the org that owns it, adopts an agent",
    );
  if (agent.retiredAt !== null)
    throw new HttpError({
      status: 409,
      type: "retired",
      message:
        "A retired agent can't be adopted; its agents moved up to its creator",
    });
  const tree = AgentsSql.selectTree(context.sql, agent.accountId);
  if (tree === undefined)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not an agent",
    });
  const chain = byAgent ? [principal.id, ...principal.chain] : [principal.id];
  if (chain.length > MAX_CLAIMS_CHAIN)
    throw invalid(
      "an agent's chain is at most " +
        String(MAX_CLAIMS_CHAIN) +
        " deep (this one would be " +
        String(chain.length) +
        ")",
    );
  const answer = { accountId: agent.accountId, creatorId: principal.id, chain };
  if (
    tree.creatorId === principal.id &&
    tree.chain.length === chain.length &&
    tree.chain.every((id, i) => id === chain[i])
  )
    return answer;
  await AgentsClient.addChild(
    {
      AccountDomain: context.env.AccountDomain,
      token: await claimFor(context, "tree", "auth", principal.id, rid),
    },
    { accountId: principal.id },
    { childId: agent.accountId, tokenId: null },
  );
  const was = tree.creatorId;
  const limited = byAgent
    ? false
    : await BudgetMoneyOps.limitedNow(context, rid);
  AuditActs.byCaller(access, now, () => {
    AgentsSql.rechain(
      context.sql,
      agent.accountId,
      was,
      { creatorId: principal.id, chain },
      now,
    );
    if (was !== principal.id) {
      auditMove(context, was, principal.id);
      for (const notice of adoptedNotices(
        agent,
        AuditActs.actorOf(access).login ?? "Someone",
        tree.chain,
        chain,
        now,
      ))
        enqueueNotice(context, notice);
    }
    if (was === principal.id)
      BudgetMoneyOps.followChain(context, principal.id, chain, now);
    else
      BudgetMoneyOps.moveTo(
        context,
        { creatorId: principal.id, retired: false, limited },
        now,
      );
    StreamOps.record(
      context,
      { type: "account/chain", accountId: agent.accountId, chain },
      now,
    );
    StreamOps.scheduleDelivery(context, now, 0);
    TreeSql.markListed(context.sql, now);
    TreeSql.startRechain(context.sql);
    queueStep(context, now);
  });
  // The owner's list hears before this answers (1), and the directory through it: it says whom an agent
  // answers to, and adopting can change the person. Where that fails, it names the old one until tree/step tells it again.
  await tellListedNow(context, rid);
  if (was !== principal.id)
    try {
      await AgentsClient.dropChild(
        {
          AccountDomain: context.env.AccountDomain,
          token: await claimFor(context, "tree", "auth", was, rid),
        },
        { accountId: was },
        String(agent.accountId),
      );
    } catch (error) {
      console.error("adopt: the old creator kept its child record", was, error);
    }
  // Its new creator tells it the choice a person made for that creator, if any (tree narrow).
  if (byAgent)
    await AgentsClient.addChild(
      {
        AccountDomain: context.env.AccountDomain,
        token: await claimFor(context, "tree", "auth", principal.id, rid),
      },
      { accountId: principal.id },
      { childId: agent.accountId, tokenId: null, arrived: true },
    );
  return answer;
}

/** POST /tree/children/:id/reassign's body: the agent of this account's the child is handed to. */
function parseReassign(body: unknown): Agents.ReassignBody {
  const to = AccountOps.isRecord(body) ? body["to"] : undefined;
  if (typeof to !== "number" || !Number.isSafeInteger(to) || to <= 0)
    throw invalid("to: the id of another agent this account made");
  return { to };
}

const conflict = (type: string, message: string): HttpError =>
  new HttpError({ status: 409, type, message });

/**
 * Who may hand on this account's agents: the account itself (an agent's session may: it's how a lead
 * reorganizes its reports), its person owner, or an owner of its organization (its Tenant, 1). Never
 * a fine-grained token. Another agent with agents: write takes one as its own by adopting it.
 */
async function requireReassigner(access: Account.ContextAccess): Promise<void> {
  AccountOps.requireFullCredential(access);
  if (AccountOps.isSelf(access) || AccountOps.isPersonOwner(access)) return;
  if (await AccountOps.isOrgOwner(access)) return;
  throw forbidden(
    "Only an agent itself, its owner or an owner of its organization hands on the agents it made",
  );
}

/**
 * What a reassign of `childId` to `to` checks here: this account is live, both are its children and
 * not the same, the chain `childId` would head stays within MAX_CLAIMS_CHAIN, and a retired child
 * stays. The chain.
 */
function requireReassignable(
  context: Account.Context,
  childId: number,
  to: number,
): readonly number[] {
  const { sql, entity } = context;
  const self = entity.accountId;
  if (entity.revokedAt !== null || entity.retiredAt !== null)
    throw conflict(
      "revoked",
      "This account is revoked or retired: its agents are moving on without it",
    );
  if (childId === to)
    throw invalid("to: another of your agents, not the one you hand on");
  if (!TreeSql.hasChild(sql, childId))
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not one of your own agents: you hand on only those you made",
    });
  if (!TreeSql.hasChild(sql, to))
    throw invalid("to: not one of your own agents");
  const chain = [to, self, ...(AgentsSql.selectTree(sql, self)?.chain ?? [])];
  if (chain.length > MAX_CLAIMS_CHAIN)
    throw invalid(
      "an agent's chain is at most " +
        String(MAX_CLAIMS_CHAIN) +
        " deep (this one would be " +
        String(chain.length) +
        ")",
    );
  return chain;
}

/** A reassign asked while `pending` moves the child: answered the same when it's this one, else 409. */
function samePending(
  pending: TreeSql.Move,
  answer: Agents.Reassigned,
): Agents.Reassigned {
  if (pending.kind === "reassigned" && pending.toId === answer.to)
    return answer;
  throw conflict(
    "moving",
    "That agent is moving to another creator already; ask again once it has",
  );
}

/**
 * POST /tree/children/:id/reassign: this account hands `childId`, one of the agents it made, to `to`,
 * another, which then answers for it (fund, set its budget, steer, stop, revoke) and heads its chain.
 * Money of its own goes with it; with none, it spends from `to`'s budget once it arrives. Checked here, then each one's profile (2, anonymous): the child not retired, `to` live;
 * Grants don't nest (#105), so its own stays as it is; once it arrives, `to` tells it the choice a
 * person made for `to`, if any, which it keeps within and holds as its own (addChild). One
 * transaction writes the TreeMove, and the saga carries it out (202). A
 * repeat while it's moving answers the same. Bound 3, with the standing check (1).
 */
async function reassign(
  access: Account.ContextAccess,
  childId: number,
  body: Agents.ReassignBody,
  now: number,
): Promise<Agents.Reassigned> {
  await requireReassigner(access);
  const { context } = access;
  const { sql } = context;
  const answer = { agent: childId, to: body.to };
  const pending = TreeSql.selectMove(sql, childId);
  if (pending !== undefined) return samePending(pending, answer);
  requireReassignable(context, childId, body.to);
  const anonymous = {
    AccountDomain: context.env.AccountDomain,
    token: undefined,
  };
  const [child, to] = await Promise.all([
    AccountClient.getAccount(anonymous, { accountId: childId }),
    AccountClient.getAccount(anonymous, { accountId: body.to }),
  ]);
  if (child.retiredAt !== null)
    throw conflict("retired", "That agent is retired: it answers to no one");
  if (to.revokedAt !== null || to.retiredAt !== null)
    throw conflict(
      "revoked",
      "The agent you'd hand it to is revoked or retired",
    );
  const by = AccountOps.principalOf(access)?.id ?? null;
  // The reassign's act, begun here by the caller: the child's entries for the move are part of it.
  const { caller } = access;
  const cause = Audit.causeOf(
    caller.kind === "claims" ? caller.opened.claims : undefined,
  );
  // After the awaits: judged again on the rows as they stand now.
  return context.storage.transactionSync(() => {
    const again = TreeSql.selectMove(sql, childId);
    if (again !== undefined) return samePending(again, answer);
    const chain = requireReassignable(context, childId, body.to);
    TreeSql.insertMove(sql, {
      childId,
      toId: body.to,
      chain,
      kind: "reassigned",
      byId: by,
      at: now,
      // No narrowing ahead of the move (#105): `to` tells it its choice once it arrives.
      grant: null,
      cause,
    });
    queueStep(context, now);
    return answer;
  });
}

/** POST /tree/rechain's body: the new creator, and the chain it heads. */
function parseRechain(body: unknown): Agents.RechainBody {
  const isId = (v: unknown): v is number =>
    typeof v === "number" && Number.isSafeInteger(v) && v > 0;
  const to = AccountOps.isRecord(body) ? body["to"] : undefined;
  const chain = AccountOps.isRecord(body) ? body["chain"] : undefined;
  const list: readonly unknown[] = Array.isArray(chain) ? chain : [];
  const ids = list.filter(isId);
  if (
    !isId(to) ||
    !Array.isArray(chain) ||
    ids.length === 0 ||
    ids.length !== list.length ||
    ids[0] !== to
  )
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "to: the new creator; chain: its ids, the new creator first",
    });
  const move = AccountOps.isRecord(body) ? body["move"] : undefined;
  if (move === undefined) return { to, chain: ids };
  const kind = AccountOps.isRecord(move) ? move["kind"] : undefined;
  const byId = AccountOps.isRecord(move) ? move["byId"] : undefined;
  const from = AccountOps.isRecord(move) ? move["from"] : undefined;
  if (
    (kind !== "reassigned" && kind !== "passed") ||
    !(byId === null || isId(byId)) ||
    !isId(from)
  )
    throw invalid(
      'move: {kind: "reassigned" or "passed", byId: an id or null, from: an id, cause}, or absent',
    );
  const cause = AccountOps.isRecord(move)
    ? Audit.parseCause(move["cause"])
    : null;
  return { to, chain: ids, move: { kind, byId, from, cause } };
}

/** The creator is auth acting for this account, for the tree. 403 otherwise. */
function requireTreeService(access: Account.ContextAccess): void {
  if (actingFor(access, "tree") !== access.context.entity.accountId)
    throw forbidden("Only auth records this account's children");
}

/**
 * POST /tree/children: a child this account made (with the token that made it), or that moved up. One that arrives while
 * this account is revoked is revoked by the cascade, started or moved back for it.
 */
function addChild(
  access: Account.ContextAccess,
  body: Agents.ChildBody,
  now: number,
): void {
  requireTreeService(access);
  const { context } = access;
  const { childId, tokenId, grantVersion, arrived } = body;
  context.storage.transactionSync(() => {
    // Rechained, so it answers to this account now: what this told it before then, it refused.
    if (arrived === true) {
      followChild(context, childId, now);
      queueNarrow(context, childId - 1, now);
      return;
    }
    if (tokenId !== null)
      CredentialSql.insertTokenAgent(context.sql, tokenId, childId, now);
    recordChild(context, childId, now);
    // Its grant was checked against an older one of this agent's: it hears the one that stands.
    if (grantVersion !== undefined) {
      const grant = AgentsSql.selectGrant(
        context.sql,
        context.entity.accountId,
      );
      if (grant?.version !== grantVersion)
        queueNarrow(context, childId - 1, now);
    }
  });
}

/** Record a child here (a creator's own act, or POST /tree/children), in one transaction. */
function recordChild(
  context: Account.Context,
  childId: number,
  now: number,
): void {
  context.storage.transactionSync(() => {
    TreeSql.insertChild(context.sql, childId, now);
    followChild(context, childId, now);
  });
}

/**
 * A child here follows what this account already did: retired, it moves on up; revoked, it's revoked.
 */
function followChild(
  context: Account.Context,
  childId: number,
  now: number,
): void {
  if (context.entity.retiredAt !== null) {
    TreeSql.rewindRetire(context.sql, childId);
    queueStep(context, now);
  }
  if (context.entity.revokedAt === null) return;
  TreeSql.startCascade(context.sql, now);
  TreeSql.rewindCascade(context.sql, childId);
  queueStep(context, now);
}

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

/** POST /tree/children's body. */
function parseChild(body: unknown): Agents.ChildBody {
  const isId = (v: unknown): v is number =>
    typeof v === "number" && Number.isSafeInteger(v) && v > 0;
  const isCount = (v: unknown): v is number =>
    typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
  if (!AccountOps.isRecord(body)) throw invalid("Expected an object");
  const { childId, tokenId, grantVersion, arrived } = body;
  if (!isId(childId)) throw invalid("childId: an account id");
  if (tokenId !== null && typeof tokenId !== "string")
    throw invalid("tokenId: the token that made it, or null");
  if (grantVersion !== undefined && !isCount(grantVersion))
    throw invalid("grantVersion: a grant's version, or absent");
  if (arrived !== undefined && arrived !== true)
    throw invalid("arrived: true, or absent");
  return { childId, tokenId, grantVersion, arrived };
}

/** POST /tree/making's body. */
function parseMaking(body: unknown): Agents.MakingBody {
  if (!AccountOps.isRecord(body)) throw invalid("Expected an object");
  const { childId, budget } = body;
  if (
    typeof childId !== "number" ||
    !Number.isSafeInteger(childId) ||
    childId <= 0
  )
    throw invalid("childId: an account id");
  if (budget !== null && !BudgetOps.isAmount(budget))
    throw invalid("budget: null or " + BudgetOps.AMOUNT);
  const asked = body["grant"];
  const grant = asked === null ? null : Agents.readGrant(asked);
  if (typeof grant === "string") throw invalid(grant);
  return { childId, grant, budget };
}

/**
 * POST /tree/making, at the agent making another: everything the child takes from it, judged on its
 * own rows in one transaction before the child's Account exists. The maker is live, its
 * grant hasn't ended and has agents: write, and the chain has room. Then a budget for the child, if
 * one is asked, is written out of the one the maker spends from (1 call, and 1 for each it's passed on
 * to), so two creations at once can't spend the same dollar; with none, the child spends from that
 * one too. Grants don't nest (#105): the child
 * gets the grant asked for, or the maker's own when none is, held only to the choice a person made for
 * the maker, which it holds as its own. The child is recorded here,
 * and again once it's constructed (POST /tree/children), for a revoke that ran in between and found
 * no account. A creation tried again finds it recorded: judged again, and given nothing more.
 */
async function startMaking(
  access: Account.ContextAccess,
  body: Agents.MakingBody,
  now: number,
): Promise<Agents.Making> {
  requireTreeService(access);
  const { context } = access;
  const { sql, entity } = context;
  const { making, added } = context.storage.transactionSync(() => {
    const tree = AgentsSql.selectTree(sql, entity.accountId);
    const held = AgentsSql.selectGrant(sql, entity.accountId);
    // Unreadable is refused, never read as "no grant", which bounds nothing.
    if (entity.type !== "Bot" || tree === undefined || held === undefined)
      throw forbidden("Only an agent makes an agent here");
    if (entity.revokedAt !== null || entity.retiredAt !== null)
      throw forbidden("A revoked or retired agent makes no agents");
    // What its grant covers: an organization's agent with none makes only what reads (coverOf).
    const own = AgentsOps.coverOf(context, held.grant);
    AgentsOps.requireAgentsWrite(entity.login, own, now);
    const chosen = AgentsSql.selectChosen(sql, entity.accountId) ?? null;
    const grant = body.grant ?? held.grant;
    AgentsOps.requireWithinChosen(undefined, grant, [chosen]);
    const chain = [entity.accountId, ...tree.chain];
    if (chain.length > MAX_CLAIMS_CHAIN)
      throw invalid(
        "an agent's chain is at most " +
          String(MAX_CLAIMS_CHAIN) +
          " deep (this one would be " +
          String(chain.length) +
          ")",
      );
    return {
      making: { chain, grantVersion: held.version, grant, chosen },
      added: TreeSql.insertChild(sql, body.childId, now),
    };
  });
  try {
    const budgetId = await BudgetMoneyOps.shareMaking(
      access,
      body.childId,
      { amount: body.budget, again: !added },
      now,
    );
    return { ...making, budgetId };
  } catch (error) {
    // Refused, nothing was given: the child this recorded isn't being made.
    if (added && isFinal(error)) TreeSql.deleteChild(sql, body.childId);
    throw error;
  }
}

/** DELETE /tree/making/:id: the child wasn't made: its record goes, and its budget comes back. */
function cancelMaking(
  access: Account.ContextAccess,
  childId: number,
  now: number,
): boolean {
  requireTreeService(access);
  const { context } = access;
  return context.storage.transactionSync(() => {
    if (!TreeSql.deleteChild(context.sql, childId)) return false;
    BudgetMoneyOps.unshareMaking(context, childId, now);
    return true;
  });
}

/** DELETE /tree/children/:id: a child that moved to another creator. */
function dropChild(access: Account.ContextAccess, childId: number): boolean {
  requireTreeService(access);
  return TreeSql.deleteChild(access.context.sql, childId);
}

/** Whether a refusal answers the same however often it's asked: a 4xx, but a timeout or a throttle. */
const isFinal = (error: unknown): boolean =>
  error instanceof HttpError &&
  error.status >= 400 &&
  error.status < 500 &&
  error.status !== 408 &&
  error.status !== 429;

/**
 * Tell the listing this account's mark as of `at` (1): an agent's owner, or the directory's copy
 * for a person or an organization; and a retired agent's Inbox that it is (1). True when it's told, or refused for good.
 */
async function tellListing(
  context: Account.Context,
  at: number,
  rid: string,
): Promise<boolean> {
  const { entity, env, sql } = context;
  const revoked = entity.revokedAt !== null;
  try {
    if (entity.type === "Bot") {
      const tree = AgentsSql.selectTree(sql, entity.accountId);
      if (tree === undefined) throw new Error("an agent without a tree row");
      const token = await signService({
        keys: env.SERVICE_KEYS,
        purpose: "tree",
        aud: ["auth"],
        acting: { for: entity.accountId },
        rid,
      });
      await AgentsClient.markAgentListed(
        { AccountDomain: env.AccountDomain, token },
        { accountId: entity.ownerId },
        {
          revoked,
          retired: entity.retiredAt !== null,
          creatorId: tree.creatorId,
          at,
        },
      );
      // Retired: its Inbox passes on what's addressed to it, to whom the directory now says.
      if (entity.retiredAt !== null)
        await InboxClient.retired(
          {
            InboxDomain: env.InboxDomain,
            token: await signService({
              keys: env.SERVICE_KEYS,
              purpose: "retire",
              aud: ["repo"],
              acting: { for: entity.accountId },
              rid,
            }),
          },
          { accountId: entity.accountId },
          { at: entity.retiredAt },
        );
    } else
      await setRevoked(
        {
          reads: reads(env.directory),
          expected: DIRECTORY_MIGRATIONS.length,
        },
        entity.accountId,
        revoked,
      );
    return true;
  } catch (error) {
    console.error("tree/step: the listing", entity.accountId, error);
    return isFinal(error);
  }
}

/** Revoke one child, as auth acting for this account (1). True when done, or refused for good. */
async function revokeChild(
  context: Account.Context,
  childId: number,
  rid: string,
): Promise<boolean> {
  try {
    const token = await signService({
      keys: context.env.SERVICE_KEYS,
      // The rank goes down the tree: a descendant of an administrator's revoke is one too.
      purpose: TreeSql.selectState(context.sql).revokedByAdmin
        ? "cascade-admin"
        : "cascade",
      aud: ["auth"],
      acting: { for: context.entity.accountId },
      rid,
    });
    await AgentsClient.revokeAccount(
      { AccountDomain: context.env.AccountDomain, token },
      { accountId: childId },
    );
    return true;
  } catch (error) {
    console.error("tree/step: child", childId, error);
    return isFinal(error);
  }
}

/** auth's claim acting for `id`, for `purpose`, to another Account or to repo. */
async function claimFor(
  context: Account.Context,
  purpose: string,
  aud: "auth" | "repo",
  id: number,
  rid: string,
): Promise<string> {
  return signService({
    keys: context.env.SERVICE_KEYS,
    purpose,
    aud: [aud],
    acting: { for: id },
    rid,
  });
}

/** One child's move from this account to another creator: where to, and the chain it heads there. */
interface ChildMove {
  readonly childId: number;
  readonly toId: number;
  readonly chain: readonly number[];
  /** Why it moves, for the child's record; absent: this account retired. */
  readonly move?: Agents.RechainMove | undefined;
}

/** The rechain a move sends the child. */
const rechainBodyOf = ({
  toId,
  chain,
  move,
}: ChildMove): Agents.RechainBody => ({
  to: toId,
  chain,
  ...(move === undefined ? {} : { move }),
});

/**
 * Move one child of this account to another creator (3): recorded there first, so it's never without
 * a parent that cascades to it; then rechained; then the creator hears it has arrived.
 * Until it's rechained it refuses what its new creator tells it, for good, so the creator tells it
 * again after. True when done, or refused for good.
 */
async function moveChild(
  context: Account.Context,
  move: ChildMove,
  rid: string,
): Promise<boolean> {
  const { env } = context;
  const { childId, toId } = move;
  try {
    const creator = {
      AccountDomain: env.AccountDomain,
      token: await claimFor(context, "tree", "auth", toId, rid),
    };
    await AgentsClient.addChild(
      creator,
      { accountId: toId },
      { childId, tokenId: null },
    );
    await AgentsClient.rechainAgent(
      {
        AccountDomain: env.AccountDomain,
        token: await claimFor(
          context,
          "tree",
          "auth",
          context.entity.accountId,
          rid,
        ),
      },
      { accountId: childId },
      rechainBodyOf(move),
    );
    await AgentsClient.addChild(
      creator,
      { accountId: toId },
      { childId, tokenId: null, arrived: true },
    );
    return true;
  } catch (error) {
    console.error("tree/step: moving child", childId, error);
    return isFinal(error);
  }
}

/** A retired agent's child moves up to its creator. */
const retireMove = (tree: AgentsSql.Tree, childId: number): ChildMove => ({
  childId,
  toId: tree.creatorId,
  chain: tree.chain,
});

/** A pending move as moveChild carries it out. */
const pendingMove = (context: Account.Context, m: TreeSql.Move): ChildMove => ({
  childId: m.childId,
  toId: m.toId,
  chain: m.chain,
  move: {
    kind: m.kind,
    byId: m.byId,
    from: context.entity.accountId,
    cause: m.cause,
  },
});

/**
 * Carry out a page of pending moves (up to MOVE_PAGE, 4 calls each): one done, or refused for good, leaves this account's children, with its TreeMove.
 * True after a failure.
 */
async function movePage(
  context: Account.Context,
  rid: string,
): Promise<boolean> {
  const { sql } = context;
  const moves = TreeSql.pageMoves(sql, MOVE_PAGE);
  const done = await Promise.all(
    moves.map(
      async (m): Promise<boolean> =>
        await moveChild(context, pendingMove(context, m), rid),
    ),
  );
  context.storage.transactionSync(() => {
    for (const [i, m] of moves.entries())
      if (done[i] === true) TreeSql.finishMove(sql, m.childId);
  });
  return done.includes(false);
}

/**
 * Hand one page of this agent's repositories to its owner (1 + up to HAND_PAGE): its owner's Tenant
 * lists them, and each Repo's transfer is guarded (still this agent's; the retirement's time as the
 * generation), so a repeat is a no-op. The next cursor when every one is done; undefined after a
 * failure, so the page is read again.
 */
async function handPage(
  context: Account.Context,
  ownerId: number,
  cursor: string | null,
  retiredAt: number,
  rid: string,
): Promise<
  { readonly next: string | null; readonly handed: number } | undefined
> {
  const { env, entity } = context;
  try {
    const page = await TenantClient.listRepos(
      {
        TenantDomain: env.TenantDomain,
        token: await claimFor(context, "list", "repo", entity.accountId, rid),
      },
      { tenantId: ownerId },
      {
        ownerId: entity.accountId,
        sort: "created",
        direction: "asc",
        cursor,
        limit: HAND_PAGE,
      },
    );
    const token = await claimFor(context, "retire", "repo", ownerId, rid);
    const done = await Promise.all(
      page.repos.map(async (r) => {
        try {
          await RepoClient.transfer(
            { RepoDomain: env.RepoDomain, token },
            r.repoId,
            {
              from: entity.accountId,
              to: ownerId,
              toTenant: ownerId,
              generation: retiredAt,
              reason: "retire",
            },
          );
          return true;
        } catch (error) {
          console.error("tree/step: handing back repo", r.repoId, error);
          return isFinal(error);
        }
      }),
    );
    if (done.some((d) => !d)) return undefined;
    return { next: page.next, handed: page.repos.length };
  } catch (error) {
    console.error("tree/step: listing repos for", entity.accountId, error);
    return undefined;
  }
}

/**
 * Hand one page of this agent's work to its creator (1 + up to WORK_PAGE): its Inbox's open work
 * names the repositories, and each Repo hands back all of the agent's work there, a bounded visit
 * that names the agent on each event; what's handed isn't found again, so a repeat hands only what's
 * left. The cursor moves past the page only when every repository on it is done (none says more,
 * or it refused for good); undefined after a failure, so the page is read again. Its creator is `to`:
 * an agent shares this agent's owner, and the timeline names a person by itself. Each Repo judges the
 * creator's own role there and only takes the agent off where the creator may not be assigned.
 */
async function workPage(
  context: Account.Context,
  tree: AgentsSql.Tree,
  ownerId: number,
  cursor: string | null,
  attempt: number,
  rid: string,
): Promise<
  | {
      readonly done: boolean;
      readonly next: string | null;
      readonly handed: number;
      /** Of those, what its creator may not have. */
      readonly unreached: number;
      /** A repository's hand-back failed and will be tried again, after a backoff. */
      readonly failed: boolean;
    }
  | undefined
> {
  const { env, entity } = context;
  const giveUp = attempt >= WORK_GIVE_UP_AFTER;
  try {
    const page = await InboxClient.openWork(
      {
        InboxDomain: env.InboxDomain,
        token: await claimFor(
          context,
          "involved",
          "repo",
          entity.accountId,
          rid,
        ),
      },
      { accountId: entity.accountId },
      { cursor, limit: WORK_PAGE },
    );
    const repoIds = [...new Set(page.items.map((i) => i.repoId))];
    const token = await claimFor(
      context,
      "retire",
      "repo",
      entity.accountId,
      rid,
    );
    // The chain runs creator first up to the person at its root: longer than one, the creator is an
    // agent, whose own chain is the rest. Repo judges its role there with it.
    const to = {
      accountId: tree.creatorId,
      ownerId: tree.chain.length > 1 ? ownerId : null,
      chain: tree.chain.slice(1),
    };
    const visits = await Promise.all(
      repoIds.map(async (repoId) => {
        try {
          const answer = await RepoClient.handBack(
            { RepoDomain: env.RepoDomain, token },
            repoId,
            { agentId: entity.accountId, ownerId, to },
          );
          return {
            done: !answer.more,
            handed: answer.handed,
            unreached: answer.unreached,
            failed: false,
          };
        } catch (error) {
          console.error("tree/step: handing back work in", repoId, error);
          if (isFinal(error))
            return { done: true, handed: 0, unreached: 0, failed: false };
          if (giveUp) {
            console.error(
              "tree/step: gave up handing back work in",
              repoId,
              "after",
              attempt,
              "failed steps",
            );
            return { done: true, handed: 0, unreached: 0, failed: false };
          }
          return { done: false, handed: 0, unreached: 0, failed: true };
        }
      }),
    );
    return {
      done: visits.every((v) => v.done),
      next: page.next,
      handed: visits.reduce((n, v) => n + v.handed, 0),
      unreached: visits.reduce((n, v) => n + v.unreached, 0),
      failed: visits.some((v) => v.failed),
    };
  } catch (error) {
    console.error("tree/step: reading open work of", entity.accountId, error);
    return undefined;
  }
}

const plural = (n: number, one: string, many: string): string =>
  String(n) + " " + (n === 1 ? one : many);

/**
 * What a retired agent's creator is told once all it left is theirs. It names no repository: they
 * may not read it. `handed`: some of it is theirs to do now; with none, it's only information.
 */
function retiredNews(
  login: string,
  { workHanded, moved }: Pick<TreeSql.State, "workHanded" | "moved">,
  unreached: number,
): { readonly title: string; readonly handed: boolean } {
  const given = workHanded - unreached;
  const parts = [
    ...(given === 0
      ? []
      : [plural(given, "open item was", "open items were") + " handed to you"]),
    ...(unreached === 0
      ? []
      : [
          unreached === 1
            ? "1 item in a repository you can't reach was left unassigned"
            : String(unreached) +
              " items in repositories you can't reach were left unassigned",
        ]),
    ...(moved === 0
      ? []
      : [
          plural(moved, "agent it made reports", "agents it made report") +
            " to you now",
        ]),
  ];
  return {
    title:
      login +
      " was retired" +
      (parts.length === 0 ? "" : ": " + parts.join("; ")),
    handed: given > 0,
  };
}

/**
 * The open issues and pull requests that involve the reader, latest first: what was just handed to
 * them leads it. Not those items alone: only how many there were is counted.
 */
const OPEN_WORK = "/search?type=issues&q=is%3Aopen";

/** One line to someone whose agent this was (tree/notice): what a retirement left them, or who adopted it. */
interface TreeNotice {
  readonly to: number;
  /** Its event, so a second sending changes nothing; absent, the retirement's. */
  readonly event?: string | undefined;
  readonly title: string;
  /** Open items came to them. Absent (queued before this was kept): told as information. */
  readonly handed?: boolean | undefined;
  readonly at: number;
  /** Failures before it. */
  readonly attempt?: number | undefined;
}

/**
 * What an adoption by `by`, who heads `chain` now, tells whoever the agent answered to: its maker, and
 * the person at the top of the chain it had. Someone no longer above it reads no more of it, and it
 * says so.
 */
function adoptedNotices(
  agent: { readonly accountId: number; readonly login: string },
  by: string,
  was: readonly number[],
  chain: readonly number[],
  now: number,
): TreeNotice[] {
  const told = new Set(
    [was.at(0), was.at(-1)].filter(
      (id): id is number => id !== undefined && id !== chain[0],
    ),
  );
  return [...told].map((to) => ({
    to,
    event: "adopted:" + String(agent.accountId) + ":" + String(now),
    title: chain.includes(to)
      ? `${by} adopted ${agent.login}: it answers to them now, and you're still above it`
      : `${by} adopted ${agent.login}: it answers to them now, and you can't read its transcripts anymore. Your own messages with it are still yours to read`,
    at: now,
  }));
}

/** Call inside the transaction that did what it tells. */
function enqueueNotice(
  context: Account.Context,
  notice: TreeNotice,
  scheduled = notice.at,
): void {
  QueueSql.enqueue(
    context.sql,
    { type: "tree/notice", ...notice },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled },
  );
}

/**
 * Tell whoever this agent answered to, once (1), as an account notice: what its retirement left them,
 * beside the items' own lines, or that someone adopted it. A second sending changes nothing.
 */
async function tellNotice(
  context: Account.Context,
  notice: TreeNotice,
): Promise<void> {
  const { entity, env } = context;
  if (entity.type !== "Bot") return;
  const event =
    notice.event ??
    (entity.retiredAt === null
      ? undefined
      : "retired:" + String(entity.accountId) + ":" + String(entity.retiredAt));
  if (event === undefined) return;
  try {
    const token = await claimFor(
      context,
      "deliver",
      "repo",
      notice.to,
      crypto.randomUUID(),
    );
    await InboxClient.deliver(
      { InboxDomain: env.InboxDomain, token },
      { accountId: notice.to },
      {
        event,
        repo: null,
        subject: {
          type: "AccountNotice",
          title: notice.title,
          url: notice.handed === true ? OPEN_WORK : "/agents/" + entity.login,
        },
        // Work handed over is ready for them; a retirement that left them none is information.
        reason: notice.handed === true ? "account" : "state_change",
        involved: null,
        actor: null,
        retiredMentionId: null,
        watch: null,
        state: null,
        look: false,
        admin: false,
        at: notice.at,
      },
    );
  } catch (error) {
    console.error("tree/notice: telling", notice.to, error);
    if (isFinal(error)) return;
    const attempt = (notice.attempt ?? 0) + 1;
    enqueueNotice(
      context,
      { ...notice, attempt },
      Date.now() + Math.min(RETRY_BASE_MS * 2 ** attempt, RETRY_CAP_MS),
    );
  }
}

/**
 * One page of a retirement's hand-back: children first, then repositories, then its work. True after
 * a failure.
 */
async function retirePage(
  context: Account.Context,
  rid: string,
): Promise<boolean> {
  const { sql, entity } = context;
  const state = TreeSql.selectState(sql);
  if (entity.type !== "Bot" || entity.retiredAt === null) return false;
  if (state.retirePhase === "children") {
    const tree = AgentsSql.selectTree(sql, entity.accountId);
    if (tree === undefined) return false;
    const children = TreeSql.pageChildren(sql, state.retireAfter, MOVE_PAGE);
    const done = await Promise.all(
      children.map((id) => moveChild(context, retireMove(tree, id), rid)),
    );
    let after = state.retireAfter;
    let moved = 0;
    let failed = false;
    for (const [i, id] of children.entries()) {
      if (done[i] !== true) {
        failed = true;
        break;
      }
      after = id;
      moved++;
    }
    TreeSql.advanceRetireChildren(sql, {
      after,
      gen: state.retireGen,
      moved,
    });
    return failed;
  }
  if (state.retirePhase === "repos") {
    const page = await handPage(
      context,
      entity.ownerId,
      state.reposCursor,
      entity.retiredAt,
      rid,
    );
    if (page === undefined) return true;
    TreeSql.advanceRetireRepos(sql, page);
    return false;
  }
  if (state.workPending) {
    const tree = AgentsSql.selectTree(sql, entity.accountId);
    // Nobody above it: its work stays where it is.
    if (tree === undefined) {
      TreeSql.advanceRetireWork(sql, {
        done: true,
        next: null,
        handed: 0,
        unreached: 0,
      });
      return false;
    }
    const page = await workPage(
      context,
      tree,
      entity.ownerId,
      state.workAfter,
      state.attempt,
      rid,
    );
    if (page === undefined) return true;
    context.storage.transactionSync(() => {
      const now = TreeSql.advanceRetireWork(sql, page);
      if (!now.workPending)
        enqueueNotice(context, {
          to: tree.creatorId,
          ...retiredNews(entity.login, now, TreeSql.selectUnreached(sql)),
          at: Date.now(),
        });
    });
    // A repository that has more takes this page again, at once; one that failed, after a backoff
    // (never at once: a hand-back that fails every time would otherwise run as fast as the queue).
    return page.failed;
  }
  return false;
}

/**
 * One page of this agent's children told its new chain (up to RECHAIN_PAGE), as auth acting for
 * this agent, their creator: each heads it with this agent and starts its own children's page. The
 * cursor stops before the first that failed; true after a failure.
 */
async function rechainPage(
  context: Account.Context,
  after: number,
  gen: number,
  rid: string,
): Promise<boolean> {
  const { sql, entity, env } = context;
  const tree = AgentsSql.selectTree(sql, entity.accountId);
  if (tree === undefined) {
    TreeSql.advanceRechain(sql, gen, Number.MAX_SAFE_INTEGER);
    return false;
  }
  const chain = [entity.accountId, ...tree.chain];
  const children = TreeSql.pageChildren(sql, after, RECHAIN_PAGE);
  const done = await Promise.all(
    children.map(async (childId) => {
      try {
        await AgentsClient.rechainAgent(
          {
            AccountDomain: env.AccountDomain,
            token: await claimFor(
              context,
              "tree",
              "auth",
              entity.accountId,
              rid,
            ),
          },
          { accountId: childId },
          { to: entity.accountId, chain },
        );
        return true;
      } catch (error) {
        console.error("tree/step: rechaining child", childId, error);
        return isFinal(error);
      }
    }),
  );
  let reached = after;
  let failed = false;
  for (const [i, id] of children.entries()) {
    if (done[i] !== true) {
      failed = true;
      break;
    }
    reached = id;
  }
  TreeSql.advanceRechain(sql, gen, reached);
  return failed;
}

/** POST /tree/narrow's body: the choice a person made for the creator, and its grant's version. */
function parseNarrow(body: unknown): Agents.NarrowBody {
  if (!AccountOps.isRecord(body)) throw invalid("Expected an object");
  const chosen = body["chosen"];
  if (!AccountOps.isRecord(chosen)) throw invalid("chosen: {by, at, grant}");
  const { by, at } = chosen;
  const grant = Agents.readGrant(chosen["grant"]);
  if (typeof grant === "string") throw invalid(grant);
  if (
    typeof by !== "number" ||
    !Number.isSafeInteger(by) ||
    typeof at !== "number" ||
    !Number.isSafeInteger(at)
  )
    throw invalid("chosen: {by, at, grant}");
  return {
    chosen: { by, at, grant },
    version: AgentsOps.parseVersion(body["version"]),
  };
}

/** Tell the children past `after` the choice made for this agent, from its queue; in the caller's transaction. */
function queueNarrow(
  context: Account.Context,
  after: number,
  now: number,
): void {
  TreeSql.startNarrow(context.sql, after);
  queueStep(context, now);
}

/**
 * POST /tree/narrow, at a child: a person chose its creator's grant (#105), so it keeps what lies
 * within that and holds it as its own choice, the person's (within any it held already), and its own
 * agents hear it after. Told again, or told an older one than it has heard, it changes nothing.
 */
async function narrow(
  access: Account.ContextAccess,
  body: Agents.NarrowBody,
  now: number,
): Promise<void> {
  const { sql, entity } = access.context;
  const tree = AgentsSql.selectTree(sql, entity.accountId);
  const held = AgentsSql.selectGrant(sql, entity.accountId);
  const from = actingFor(access, "tree");
  if (from === undefined || tree?.creatorId !== from || held === undefined)
    throw forbidden("Only the agent's creator narrows it with its own grant");
  if (body.version < (TreeSql.selectHeard(sql, from) ?? 0)) return;
  TreeSql.setHeard(sql, from, body.version);
  const mine = AgentsSql.selectChosen(sql, entity.accountId);
  const chosen: Agents.Chosen = {
    by: body.chosen.by,
    at: body.chosen.at,
    grant:
      mine === undefined
        ? body.chosen.grant
        : AgentsOps.withinGrant(mine.grant, body.chosen.grant),
  };
  const next = AgentsOps.withinGrant(held.grant, chosen.grant);
  if (
    AgentsOps.sameGrant(held.grant, next) &&
    mine !== undefined &&
    AgentsOps.sameGrant(mine.grant, chosen.grant)
  )
    return;
  await AgentsOps.writeGrant(access, held.version, next, now, chosen);
}

/** One page of this agent's children told the choice made for it as it stands now. True after a failure. */
async function narrowPage(
  context: Account.Context,
  after: number,
  gen: number,
  rid: string,
): Promise<boolean> {
  const { sql, entity, env } = context;
  const held = AgentsSql.selectGrant(sql, entity.accountId);
  const chosen = AgentsSql.selectChosen(sql, entity.accountId);
  // No choice holds nothing: grants don't nest (#105).
  if (held === undefined || chosen === undefined) {
    TreeSql.advanceNarrow(sql, gen, Number.MAX_SAFE_INTEGER);
    return false;
  }
  const children = TreeSql.pageChildren(sql, after, RECHAIN_PAGE);
  const done = await Promise.all(
    children.map(async (childId) => {
      try {
        const token = await claimFor(
          context,
          "tree",
          "auth",
          entity.accountId,
          rid,
        );
        await AgentsClient.narrowAgent(
          { AccountDomain: env.AccountDomain, token },
          { accountId: childId },
          { chosen, version: held.version },
        );
        return true;
      } catch (error) {
        console.error("tree/step: narrowing child", childId, error);
        return isFinal(error);
      }
    }),
  );
  const stopped = done.indexOf(false);
  const told = stopped === -1 ? children : children.slice(0, stopped);
  TreeSql.advanceNarrow(sql, gen, told.at(-1) ?? after);
  return stopped !== -1;
}

/**
 * The tree/step message (must not be lost; never throws): the listing if it's owed (1), then one
 * page of work, its cursor stopping before the first that failed: a revoke's cascade (CASCADE_PAGE)
 * first, else a narrowing, else pending moves, else a
 * retirement's hand-back (retirePage), else a new chain. What's left queues the next step: at once
 * after progress, with backoff after a failure.
 */
async function step(context: Account.Context): Promise<void> {
  const { sql } = context;
  const rid = crypto.randomUUID();
  const state = TreeSql.selectState(sql);
  let failed = false;
  if (state.listedDirty) {
    if (await tellListing(context, state.markAt, rid))
      TreeSql.clearListed(sql, state.markAt);
    else failed = true;
  }
  if (!failed && state.cascadeAt !== null) {
    const page = TreeSql.selectState(sql);
    const children = TreeSql.pageChildren(sql, page.after, CASCADE_PAGE);
    const done = await Promise.all(
      children.map((id) => revokeChild(context, id, rid)),
    );
    let after = page.after;
    let reached = 0;
    for (const [i, id] of children.entries()) {
      if (done[i] !== true) {
        failed = true;
        break;
      }
      after = id;
      reached++;
    }
    TreeSql.advanceCascade(sql, { after, gen: page.gen, reached });
  } else if (!failed && state.narrowAfter !== null)
    // Before a retirement's page: its children keep no more than it held when they move up.
    failed = await narrowPage(context, state.narrowAfter, state.narrowGen, rid);
  else if (!failed && TreeSql.hasMoves(sql)) {
    // Before a retirement's page, which waits for them, and so never finds a child that's moving.
    failed = await movePage(context, rid);
  } else if (!failed && (state.retirePhase !== null || state.workPending))
    failed = await retirePage(context, rid);
  else if (!failed && state.rechainAfter !== null)
    failed = await rechainPage(
      context,
      state.rechainAfter,
      state.rechainGen,
      rid,
    );
  const now = Date.now();
  context.storage.transactionSync(() => {
    const next = TreeSql.selectState(sql);
    const owed =
      next.listedDirty ||
      next.cascadeAt !== null ||
      next.retirePhase !== null ||
      next.workPending ||
      next.rechainAfter !== null ||
      next.narrowAfter !== null ||
      TreeSql.hasMoves(sql);
    const attempt = failed ? next.attempt + 1 : 0;
    TreeSql.setQueued(sql, owed, attempt);
    if (!owed) return;
    QueueSql.enqueue(
      sql,
      { type: "tree/step" },
      {
        priority: Queue.PRIORITY_BACKGROUND,
        scheduled: failed
          ? now + Math.min(RETRY_BASE_MS * 2 ** next.attempt, RETRY_CAP_MS)
          : now,
      },
    );
  });
}

export type { TreeNotice };
export {
  CASCADE_PAGE,
  requireRevoker,
  STEP_COST,
  tellNotice,
  addChild,
  parseChild,
  cancelMaking,
  dropChild,
  adopt,
  narrow,
  parseMaking,
  parseNarrow,
  queueNarrow,
  startMaking,
  parseCreator,
  parseRechain,
  parseReassign,
  reassign,
  rechain,
  rechainBodyOf,
  pendingMove,
  retireMove,
  recordChild,
  restore,
  retire,
  revoke,
  step,
};
