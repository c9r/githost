// What an agent may do with a repository's keys now, for the keys Domain's one question on every use
// (keys/keys-ops.ts). Two halves, each from the rows of whoever keeps them:
//
// - its home (its owner's Tenant): it and every agent above it have a live grant that names the
//   repository. A lead cut off stops those below it here at once, while its revocation is still working
//   its way down to them. A stop is the agent's own: those under a stopped one carry on;
// - the repository's payer's Tenant: it and everyone above it still has a role there. A public
//   repository's openness isn't one.
//
// No seal is read, so nothing here can tell a seal older than a grant: what counts is the grant now.
import { isAgentId } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import { mintRepoSeal } from "../../repo/mint.ts";
import * as DirectorySql from "../directory/directory-sql.ts";
import * as TenantClient from "../tenant-client.ts";
import type * as Tenant from "../tenant.ts";
import { isNoGrant, storedGrant } from "./reach-grant.ts";
import * as ReachSql from "./reach-sql.ts";
import type * as Reach from "./reach.ts";

/** Whether this agent's own grant, as its home keeps it, is live and names the repository. */
function grantStands(
  context: Tenant.Context,
  accountId: number,
  repoId: number,
  now: number,
): Reach.KeyRefusal | null {
  const row = ReachSql.selectGrant(context.sql, accountId);
  const grant = row === undefined ? undefined : storedGrant(row.limits);
  // No row, or one that doesn't read: refused, never taken as unrestricted.
  if (grant === undefined) return "agent";
  if (grant === null) return null;
  if (grant.expiresAt !== null && grant.expiresAt <= now) return "agent";
  if (grant.repos === "all") return null;
  if (grant.repos.includes(repoId)) return null;
  return isNoGrant(grant) ? "agent" : "repository";
}

/** `GET /reach/key-grant`, at the agent's home: its half, and the chain the other half needs. */
function keyGrant(
  context: Tenant.Context,
  accountId: number,
  repoId: number,
  now: number,
): Reach.KeyGrant {
  const chain = DirectorySql.selectChain(context.sql, accountId);
  if (
    DirectorySql.selectAccount(context.sql, accountId)?.kind !== "Bot" ||
    // Every agent was made by someone, so one with no chain kept is one we can't judge.
    chain === null ||
    chain.length === 0
  )
    return { may: false, why: "agent" };
  for (const id of [accountId, ...chain.filter(isAgentId)]) {
    const why = grantStands(context, id, repoId, now);
    if (why !== null) return { may: false, why };
  }
  const own = ReachSql.selectGrant(context.sql, accountId);
  if (own === undefined) return { may: false, why: "agent" };
  if (own.stopped !== null) return { may: false, why: "stopped" };
  return { may: true, chain, endedAt: own.endedAt };
}

/** Most repositories answered for one agent: past it the answer says there are more. */
const MAX_AGENT_KEYS = 100;

/** `PUT /reach/agent-keys/:accountId`, at the agent's home: it's about to be given a key of a repository. */
function noteAgentKeys(
  context: Tenant.Context,
  accountId: number,
  repoId: number,
): void {
  if (DirectorySql.selectAccount(context.sql, accountId)?.kind !== "Bot")
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "No such agent here",
    });
  ReachSql.insertAgentKeys(context.sql, accountId, repoId);
}

/** `GET /reach/agent-keys/:accountId`, at the agent's home: where it may have a key. */
function agentKeys(
  context: Tenant.Context,
  accountId: number,
): Reach.AgentKeys {
  const repoIds = ReachSql.selectAgentKeys(
    context.sql,
    accountId,
    MAX_AGENT_KEYS + 1,
  );
  return {
    repoIds: repoIds.slice(0, MAX_AGENT_KEYS),
    more: repoIds.length > MAX_AGENT_KEYS,
    below: ReachSql.hasAgentKeysBelow(context.sql, accountId),
  };
}

async function homeKeyGrant(
  context: Tenant.Context,
  q: Reach.KeyQuery,
  now: number,
): Promise<Reach.KeyGrant> {
  if (q.homeId === context.entity.tenantId)
    return keyGrant(context, q.accountId, q.repoId, now);
  const token = await mintRepoSeal(context.env.SERVICE_KEYS, {
    sub: { kind: "service", purpose: "authorize", for: q.accountId },
    rid: crypto.randomUUID(),
  });
  try {
    return await TenantClient.keyGrant(
      { TenantDomain: context.env.TenantDomain, token },
      { tenantId: q.homeId },
      q,
    );
  } catch (error) {
    if (error instanceof HttpError && error.status === 404)
      return { may: false, why: "agent" };
    throw error;
  }
}

/** `GET /reach/key-standing`, at the repository's payer's: both halves (1 when its home is another). */
async function keyStanding(
  context: Tenant.Context,
  q: Reach.KeyQuery,
): Promise<Reach.KeyStanding> {
  const held = await homeKeyGrant(context, q, Date.now());
  if (!held.may) return held;
  const everyone = [q.accountId, ...held.chain].every(
    (id) =>
      ReachSql.rankOn(context.sql, q.repoId, id, {
        public: false,
        direct: true,
      }) > 0,
  );
  return everyone
    ? { may: true, endedAt: held.endedAt }
    : { may: false, why: "repository" };
}

export { agentKeys, keyGrant, keyStanding, noteAgentKeys };
