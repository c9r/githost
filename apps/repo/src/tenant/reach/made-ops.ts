// An agent an agent made, between its requests. can() ranks one from the chain its request carries;
// a list, an inbox's settle turn or a collaborators page has only its id, so this keeps its chain
// (made_agents) and ranks it by the same rule: its maker's role, within its grant, less where it
// holds a lower role itself or was shut out.
import { isAgentId } from "@githost/directory/read";
import type * as Tenant from "../tenant.ts";
import * as AuditActs from "../audit-acts.ts";
import * as MadeSql from "./made-sql.ts";
import { storedGrant } from "./reach-grant.ts";
import * as ReachAskersOps from "./reach-askers-ops.ts";
import * as ReachLoginsOps from "./reach-logins-ops.ts";
import * as ReachSql from "./reach-sql.ts";
import type { HomeGrant } from "../tenant-auth.ts";

/** How stale another home's agent may be here before its next request says it again. */
const SEEN_MS = 86_400_000;
/** How long one that doesn't come back is kept. */
const KEPT_MS = 30 * SEEN_MS;
/** How many forgotten ones one write prunes. */
const PRUNED = 100;

/** An agent another agent made. */
interface Made {
  /** Its maker first, up to its person. */
  readonly chain: readonly number[];
  /** The nearest agent above it that a person made: whose grants reach it. */
  readonly anchorId: number;
  /** It, and each agent above it as far as the anchor. */
  readonly links: readonly number[];
  /** Its grant's repositories; null for every one. */
  readonly repos: readonly number[] | null;
}

const ids = (stored: string): readonly number[] => {
  const v: unknown = JSON.parse(stored);
  return Array.isArray(v)
    ? v.filter((id): id is number => typeof id === "number")
    : [];
};

/** The agents at the front of `chain`: its maker, and that one's, as far as one a person made. */
function agentsAbove(chain: readonly number[]): readonly number[] {
  const person = chain.findIndex((id) => !isAgentId(id));
  return person < 0 ? chain : chain.slice(0, person);
}

/** What its grant at this home lets an agent reach: none when the grant is missing or lapsed. */
function grantedHere(
  context: Tenant.Context,
  accountId: number,
): readonly number[] | null {
  const row = ReachSql.selectGrant(context.sql, accountId);
  const grant = row === undefined ? undefined : storedGrant(row.limits);
  if (grant === null) return null;
  if (
    grant === undefined ||
    (grant.expiresAt !== null && grant.expiresAt <= Date.now())
  )
    return [];
  return grant.repos === "all" ? null : grant.repos;
}

/**
 * How `accountId` was made, when an agent made it; undefined for anyone else. `given` is its chain
 * where the caller knows it (its own inbox does), for an agent that hasn't been here.
 */
function of(
  context: Tenant.Context,
  accountId: number,
  given?: readonly number[],
): Made | undefined {
  if (!isAgentId(accountId)) return undefined;
  const row = MadeSql.select(context.sql, accountId);
  const chain = row === undefined ? given : ids(row.chain);
  if (chain === undefined) return undefined;
  const above = agentsAbove(chain);
  const anchorId = above.at(-1);
  if (anchorId === undefined) return undefined;
  return {
    chain,
    anchorId,
    links: [accountId, ...above],
    repos:
      row !== undefined && row.seenAt === null
        ? grantedHere(context, accountId)
        : row === undefined || row.repos === null
          ? null
          : ids(row.repos),
  };
}

/**
 * An account's own rank on a repository, as `options` count it. For an agent an agent made: the
 * lowest over it and the agents above it, no more than its person's, and 0 outside its grant.
 */
function rankOn(
  context: Tenant.Context,
  repoId: number,
  accountId: number,
  options: ReachSql.RankOptions,
  given?: readonly number[],
): number {
  const { sql } = context;
  const made = of(context, accountId, given);
  if (made === undefined)
    return ReachSql.rankOn(sql, repoId, accountId, options);
  if (made.repos !== null && !made.repos.includes(repoId)) return 0;
  return Math.min(
    ReachSql.chainRankOn(sql, repoId, made.links, options),
    ReachSql.chainRankOn(sql, repoId, [accountId, ...made.chain], {
      public: true,
      direct: true,
    }),
  );
}

/**
 * account/chain at its home: kept when an agent made it, and forgotten otherwise. Where an agent
 * that left the chain (it retired, and what it made moved up) was shut out, this one stays out. The
 * departed one's roles limit it no more: copied here they'd be roles of its own, and could outlast
 * its makers'. So it may reach more than before, never more than what's still above it allows.
 */
function chained(
  context: Tenant.Context,
  accountId: number,
  chain: readonly number[] | null,
): void {
  const anchorId = agentsAbove(chain ?? []).at(-1);
  const kept = MadeSql.select(context.sql, accountId);
  if (chain !== null && kept !== undefined) {
    const left = agentsAbove(ids(kept.chain)).filter(
      (id) => !chain.includes(id),
    );
    if (left.length > 0)
      AuditActs.following(context, Date.now(), "maker-shut-out", () => {
        for (const id of left) MadeSql.keepShutOut(context.sql, id, accountId);
      });
    if (left.length > 0) ReachAskersOps.changed(context);
  }
  if (chain === null || anchorId === undefined) {
    MadeSql.remove(context.sql, accountId);
    return;
  }
  MadeSql.put(context.sql, {
    accountId,
    anchorId,
    chain: JSON.stringify(chain),
    repos: null,
    seenAt: null,
  });
}

/** Retired or deleted: no list here names it as its maker's any more. */
function gone(context: Tenant.Context, accountId: number): void {
  MadeSql.remove(context.sql, accountId);
}

/**
 * A request of another home's agent asked its role on `repoId`: kept, so this repository's
 * administrator sees it and can shut it out. Only where the agent above it holds a role (a public
 * repository is anyone's to read), and written only when what it says is new or a day old.
 */
function visited(
  context: Tenant.Context,
  repoId: number,
  accountId: number,
  chain: readonly number[],
  grant: HomeGrant,
  now: number,
): void {
  const { sql } = context;
  const above = agentsAbove(chain);
  const anchorId = above.at(-1);
  if (!isAgentId(accountId) || anchorId === undefined) return;
  const repos =
    grant.grant === null || grant.grant.repos === "all"
      ? null
      : grant.grant.repos;
  if (repos !== null && !repos.includes(repoId)) return;
  const next: MadeSql.MadeRow = {
    accountId,
    anchorId,
    chain: JSON.stringify(chain),
    repos: repos === null ? null : JSON.stringify(repos),
    seenAt: now,
  };
  const kept = MadeSql.select(sql, accountId);
  if (
    kept !== undefined &&
    (kept.seenAt === null ||
      (kept.chain === next.chain &&
        kept.repos === next.repos &&
        kept.seenAt > now - SEEN_MS))
  )
    return;
  if (
    ReachSql.chainRankOn(sql, repoId, above, {
      public: false,
      direct: true,
    }) === 0
  )
    return;
  context.storage.transactionSync(() => {
    MadeSql.prune(sql, now - KEPT_MS, PRUNED);
    MadeSql.put(sql, next);
    ReachLoginsOps.joined(context, now);
  });
}

export type { Made };
/** The chain a visiting agent's visits left here, its maker first. */
function chainOf(made: { readonly chain: string }): readonly number[] {
  return ids(made.chain);
}

export { chainOf, chained, gone, of, rankOn, visited };
