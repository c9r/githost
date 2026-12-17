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
import {
  type DirectoryRepo,
  isAgentId,
  type Named,
  namedByIdsWithRepos,
  reads,
} from "@githost/directory/read";
import type { Principal } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import * as KeysClient from "../../keys/keys-client.ts";
import { mintRepoSeal } from "../../repo/mint.ts";
import * as DirectorySql from "../directory/directory-sql.ts";
import * as TenantAuth from "../tenant-auth.ts";
import * as TenantClient from "../tenant-client.ts";
import { KEY_REPOS } from "../tenant-routes.ts";
import * as ViewsOps from "../views/views-ops.ts";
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
    0,
    MAX_AGENT_KEYS + 1,
  );
  return {
    repoIds: repoIds.slice(0, MAX_AGENT_KEYS),
    more: repoIds.length > MAX_AGENT_KEYS,
    below: ReachSql.hasAgentKeysBelow(context.sql, accountId),
  };
}

/**
 * `GET /reach/agent-keys/:accountId/uses?after=`, at the agent's home: what it has, asked of each
 * repository on the list as it stands now (at most KEY_REPOS). For those who may read the agent's pages,
 * on their full credential: it names keys of repositories a narrower one may not cover. One that can't be
 * asked fails the page, so nobody starts an agent from a list that left a key out.
 */
async function agentKeyUses(
  access: Tenant.ContextAccess,
  accountId: number,
  after: number,
): Promise<Reach.AgentKeyUses> {
  const { context } = access;
  const { sql, env } = context;
  ViewsOps.requireAgentReader(access, accountId);
  const reader = TenantAuth.principalOf(access);
  TenantAuth.requireFullCredential(reader);
  const listed = ReachSql.selectAgentKeys(sql, accountId, after, KEY_REPOS + 1);
  const asked = listed.slice(0, KEY_REPOS);
  const token = await mintRepoSeal(env.SERVICE_KEYS, {
    sub: { kind: "service", purpose: "keys", for: reader.id },
    rid: crypto.randomUUID(),
  });
  const given = await Promise.all(
    asked.map(async (repoId) => ({
      repoId,
      keys: await KeysClient.givenTo(
        { KeysDomain: env.KeysDomain, token },
        { repoId },
        accountId,
      ),
    })),
  );
  // The repositories and who gave each key: one batch.
  const named = await namedByIdsWithRepos(
    reads(env.directory),
    given.flatMap(({ keys }) => keys.map((k) => k.givenBy)),
    given.flatMap(({ repoId, keys }) => (keys.length === 0 ? [] : [repoId])),
  );
  // As its home has it now: what it had when it was revoked isn't its again.
  const endedAt = ReachSql.selectGrant(sql, accountId)?.endedAt ?? null;
  const repos = given.flatMap(({ repoId, keys }) => {
    const has = keys.filter((k) => endedAt === null || k.givenAt > endedAt);
    if (has.length === 0) return [];
    return [
      {
        repoId,
        fullName: fullNameOf(named.repos.get(repoId)),
        mayTakeAway: mayManage(context, reader, repoId),
        keys: has.map((k) => ({
          ...k,
          givenByLogin: loginOf(named, k.givenBy),
        })),
      },
    ];
  });
  return {
    repos,
    next: listed.length > asked.length ? (asked.at(-1) ?? null) : null,
  };
}

/** A person's login, or an agent's `owner/name`; null for one the directory doesn't have now. */
function loginOf(named: Named, id: number): string | null {
  return isAgentId(id)
    ? (named.agents.get(id)?.login ?? null)
    : (named.accounts.get(id)?.login ?? null);
}

/** `rhea/ledger`, as a page names a repository. */
const fullNameOf = (repo: DirectoryRepo | undefined): string | null =>
  repo === undefined ? null : repo.owner + "/" + repo.name;

/** Whether `reader`'s role lets them manage the repository's secrets; null: not ours to say. */
function mayManage(
  context: Tenant.Context,
  reader: Principal,
  repoId: number,
): boolean | null {
  if (DirectorySql.selectRepo(context.sql, repoId) === undefined) return null;
  const rank = ReachSql.chainRankOn(
    context.sql,
    repoId,
    [reader.id, ...reader.chain],
    { public: false, direct: true },
  );
  return rank >= ReachSql.rankOf("write");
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
    ? { may: true, endedAt: held.endedAt, chain: held.chain }
    : { may: false, why: "repository" };
}

/**
 * `GET /reach/key-saver`, at an agent's home: whether `above` is above the agent now, so may change a key it
 * saved (keys-ops.ts change). In its chain as the home keeps it (account/chain, from auth's tree; never a
 * caller's word), or a person who owns this home: its person, or an owner of its organization. An agent never
 * counts as an owner. No for an account that isn't an agent homed here, and for one with no chain kept. And
 * whether the agent has retired, when those who may change its key give it too (requireGiver). No calls.
 */
function keySaver(
  context: Tenant.Context,
  q: Reach.KeySaverQuery,
): Reach.KeySaverAnswer {
  const { sql, entity } = context;
  const agent = DirectorySql.selectAccount(sql, q.accountId);
  if (agent?.kind !== "Bot" || agent.ownerId !== entity.tenantId)
    return { above: false, retired: false };
  const retired = DirectorySql.selectRetiredAt(sql, q.accountId) !== null;
  if ((DirectorySql.selectChain(sql, q.accountId) ?? []).includes(q.above))
    return { above: true, retired };
  if (isAgentId(q.above)) return { above: false, retired };
  return {
    retired,
    above:
      entity.kind === "User"
        ? q.above === entity.tenantId
        : ReachSql.selectMember(sql, q.above)?.role === "owner",
  };
}

export {
  agentKeyUses,
  agentKeys,
  keyGrant,
  keySaver,
  keyStanding,
  noteAgentKeys,
};
