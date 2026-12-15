// The tree aspect's ops: revocation and its cascade, an agent's restore, and the creator's child
// records (design/account.md, "tree"; ported from the gateway's accounts/cascade.ts and Account's
// revokeAll, revokeTree and restore).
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
import { DIRECTORY_MIGRATIONS } from "@githost/directory/schema";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as AccountSql from "../account/account-sql.ts";
import * as AgentsClient from "../agents/agents-client.ts";
import * as AgentsOps from "../agents/agents-ops.ts";
import * as AgentsSql from "../agents/agents-sql.ts";
import type * as Agents from "../agents/agents.ts";
import * as CredentialOps from "../credential/credential-ops.ts";
import type * as Credential from "../credential/credential.ts";
import { signService } from "../sign.ts";
import * as TreeSql from "./tree-sql.ts";

/** Children revoked per tree/step: with the listing's call, its cost fits any invocation's budget. */
const CASCADE_PAGE = 8;
/** What one tree/step may call: the listing (1) and a page of children. */
const STEP_COST = 1 + CASCADE_PAGE;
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
  expiresAt: null,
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

/** Is the caller in this agent's chain (its creator, or one above)? */
function isChainMember(access: Account.ContextAccess): boolean {
  const principal = AccountOps.principalOf(access);
  if (principal === undefined) return false;
  const tree = AgentsSql.selectTree(
    access.context.sql,
    access.context.entity.accountId,
  );
  return tree !== undefined && tree.chain.includes(principal.id);
}

/**
 * Who may revoke this account: an agent's person owner, or a site administrator (asked of their own
 * Account, 1, only when the owner check doesn't settle it); or, in a cascade, auth acting for the
 * agent's creator. Never a session's principal: a revoke outlasts it.
 */
async function requireRevoker(access: Account.ContextAccess): Promise<void> {
  const { entity, sql } = access.context;
  const parent = actingFor(access, "cascade");
  if (parent !== undefined) {
    const tree = AgentsSql.selectTree(sql, entity.accountId);
    if (entity.type === "Bot" && tree?.creatorId === parent) return;
    throw forbidden("A cascade revokes only the agents its account made");
  }
  AccountOps.requireNotSession(access);
  if (AccountOps.isPersonOwner(access)) return;
  if (await AccountOps.isSiteAdmin(access)) return;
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
 * below it follows (the tree/step saga). Repeating it changes nothing but makes sure the saga runs.
 */
async function revoke(
  access: Account.ContextAccess,
  now: number,
): Promise<Agents.Revoked> {
  await requireRevoker(access);
  const { context } = access;
  const already = context.entity.revokedAt;
  const revokedAt = already ?? now;
  const bumped = context.storage.transactionSync(() => {
    let bumped = false;
    if (already === null) {
      AccountOps.endAccountIn(context, { revokedAt }, now);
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
  return { accountId: context.entity.accountId, revokedAt };
}

/**
 * Who may restore an agent: its person owner, an account in its chain, or a site administrator
 * (asked of their own Account, 1, only when nothing nearer settles it). Never a session's principal.
 */
async function requireRestorer(access: Account.ContextAccess): Promise<void> {
  AccountOps.requireNotSession(access);
  if (AccountOps.isPersonOwner(access) || isChainMember(access)) return;
  if (await AccountOps.isSiteAdmin(access)) return;
  throw forbidden(
    "Only an agent's owner, its chain or a site administrator restores it",
  );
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
  await requireRestorer(access);
  if (agent.retiredAt !== null)
    throw new HttpError({
      status: 422,
      type: "retired",
      message: "A retired agent stays retired",
    });
  if (agent.revokedAt === null)
    throw new HttpError({
      status: 409,
      type: "not-revoked",
      message: "This agent isn't revoked",
    });
  const bumped = context.storage.transactionSync(() => {
    context.entity = AccountSql.update(context.sql, {
      accountId: agent.accountId,
      revokedAt: null,
    });
    TreeSql.markListed(context.sql, now);
    queueStep(context, now);
    return AgentsOps.bumpGrantVersion(context, now);
  });
  const token = await CredentialOps.createToken(context, RESTORED_TOKEN, now);
  if (bumped)
    await AgentsOps.deliverGrantChange(access, "The agent is restored");
  const slash = agent.login.indexOf("/");
  return {
    agent: {
      accountId: agent.accountId,
      ownerId: agent.ownerId,
      name: slash < 0 ? agent.login : agent.login.slice(slash + 1),
      login: agent.login,
      revoked: false,
    },
    token,
  };
}

/** The creator is auth acting for this account, for the tree. 403 otherwise. */
function requireTreeService(access: Account.ContextAccess): void {
  if (actingFor(access, "tree") !== access.context.entity.accountId)
    throw forbidden("Only auth records this account's children");
}

/**
 * POST /tree/children: a child this account made, or that moved up to it. One that arrives while
 * this account is revoked is revoked by the cascade, started or moved back for it.
 */
function addChild(
  access: Account.ContextAccess,
  childId: number,
  now: number,
): void {
  requireTreeService(access);
  recordChild(access.context, childId, now);
}

/** Record a child here (a creator's own act, or POST /tree/children), in one transaction. */
function recordChild(
  context: Account.Context,
  childId: number,
  now: number,
): void {
  context.storage.transactionSync(() => {
    TreeSql.insertChild(context.sql, childId, now);
    if (context.entity.revokedAt === null) return;
    TreeSql.startCascade(context.sql, now);
    TreeSql.rewindCascade(context.sql, childId);
    queueStep(context, now);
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
 * for a person or an organization. True when it's told, or refused for good.
 */
async function tellListing(
  context: Account.Context,
  at: number,
  rid: string,
): Promise<boolean> {
  const { entity, env } = context;
  const revoked = entity.revokedAt !== null;
  try {
    if (entity.type === "Bot") {
      const token = await signService({
        keys: env.SERVICE_KEYS,
        purpose: "tree",
        aud: ["auth"],
        acting: { for: entity.accountId },
        rid,
      });
      await AgentsClient.markAgentRevoked(
        { AccountDomain: env.AccountDomain, token },
        { accountId: entity.ownerId },
        { revoked, at },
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
      purpose: "cascade",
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

/**
 * The tree/step message (must not be lost; never throws): the listing if it's owed (1), then a page
 * of the cascade (CASCADE_PAGE), its cursor stopping before the first child that failed. What's left
 * queues the next step: at once after progress, with backoff after a failure.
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
  }
  const now = Date.now();
  context.storage.transactionSync(() => {
    const next = TreeSql.selectState(sql);
    const owed = next.listedDirty || next.cascadeAt !== null;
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

export {
  CASCADE_PAGE,
  STEP_COST,
  addChild,
  dropChild,
  recordChild,
  restore,
  revoke,
  step,
};
