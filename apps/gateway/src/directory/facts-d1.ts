// Repository search's facts and accounts' reach in D1 (program projects/platform/notebooks/
// registry-design.md "Facts"): written by the index consumer and each Tenant, straight to D1, one
// `write()` batch each (backend-d1). Set-based (json_each), so a batch's statements don't grow with
// the number of changes. They move to a store of their own (`facts`) in a later landing.

import { type Query, write } from "../d1";
import { PUSHED_AT_STEP_MS } from "../events/emit";

/** A repository turned public or private (its `publicized`/`privatized` event, by its seq). */
export interface VisibilityChange {
  id: number;
  seq: number;
  public: boolean;
}

/** What a Repo DO's state message tells repository search, with its repository id and `v`. */
export interface RepoFactsChange {
  id: number;
  v: number;
  description: string | null;
  default_branch: string | null;
  pushed_at: number | null;
}

/** Logins a Tenant sends to setReach at once. */
export const REACH_PAGE = 100;
/** A Tenant sends an unchanged count again after this long (tenant migration 0010): a day. */
export const REACH_RESEND_MS = 86_400_000;
/** Ids forgetFacts takes at once. */
export const FORGET_PAGE = 200;

// ---- queries ----

/** Visibility by event seq, for repositories that exist; a late change never undoes a newer one. */
function upsertVisQuery(visJson: string): Query<{ id: number }[]> {
  return {
    sql:
      "INSERT INTO repo_vis (id, seq, public) " +
      "SELECT c.value->>0, c.value->>1, c.value->>2 FROM json_each(?) c " +
      "WHERE EXISTS (SELECT 1 FROM repos r WHERE r.id = c.value->>0) " +
      "ON CONFLICT (id) DO UPDATE SET seq = excluded.seq, public = excluded.public " +
      "WHERE excluded.seq > repo_vis.seq " +
      "RETURNING id",
    params: [visJson],
  };
}

/** Turned public by this change: a facts row, which the Repo DO's next state message fills. */
function publicizeQuery(visJson: string): Query<{ id: number }[]> {
  return {
    sql:
      "INSERT OR IGNORE INTO repo_facts (id, name) " +
      "SELECT r.id, r.name FROM json_each(?) c " +
      "JOIN repo_vis v ON v.id = c.value->>0 AND v.seq = c.value->>1 AND v.public = 1 " +
      "JOIN repos r ON r.id = v.id " +
      "RETURNING id",
    params: [visJson],
  };
}

/** Turned private by this change: no facts row (a private repository's are its tenant's). */
function privatizeQuery(visJson: string): Query<{ id: number }[]> {
  return {
    sql:
      "DELETE FROM repo_facts WHERE id IN (" +
      "SELECT v.id FROM json_each(?) c " +
      "JOIN repo_vis v ON v.id = c.value->>0 AND v.seq = c.value->>1 AND v.public = 0) " +
      "RETURNING id",
    params: [visJson],
  };
}

/**
 * Description and default branch, by repository id and state `v` (a deleted repository's late
 * message matches no row; a recreated one has a new id). Written only when something changes.
 */
function updateFactsQuery(factsJson: string): Query<{ id: number }[]> {
  return {
    sql:
      "UPDATE repo_facts SET description = c.value->>1, default_branch = c.value->>2, state_v = c.value->>3 " +
      "FROM json_each(?) c " +
      "WHERE repo_facts.id = c.value->>0 AND repo_facts.state_v < c.value->>3 " +
      "AND (repo_facts.description IS NOT c.value->>1 OR repo_facts.default_branch IS NOT c.value->>2) " +
      "RETURNING repo_facts.id",
    params: [factsJson],
  };
}

/** The last push's time, moved forward only by PUSHED_AT_STEP_MS or more (fewer writes). */
function updatePushedQuery(pushedJson: string): Query<{ id: number }[]> {
  return {
    sql:
      "UPDATE repo_facts SET pushed_at = c.pushed " +
      "FROM (SELECT c.value->>0 AS id, max(c.value->>1) AS pushed FROM json_each(?) c GROUP BY 1) c " +
      "WHERE repo_facts.id = c.id AND (repo_facts.pushed_at IS NULL OR repo_facts.pushed_at <= c.pushed - ?) " +
      "RETURNING repo_facts.id",
    params: [pushedJson, PUSHED_AT_STEP_MS],
  };
}

function forgetFactsQuery(ids: number[]): Query<{ id: number }[]> {
  return {
    sql:
      "DELETE FROM repo_facts WHERE id IN (SELECT value FROM json_each(?)) " +
      "AND id NOT IN (SELECT id FROM repo_vis WHERE public = 1) " +
      "RETURNING id",
    params: [JSON.stringify(ids.slice(0, FORGET_PAGE))],
  };
}

function setReachQuery(
  tenant: number,
  counts: readonly { login: string; repos: number }[],
): Query<{ id: number }[]> {
  return {
    sql:
      "INSERT INTO account_reach (id, repos) " +
      "SELECT a.id, c.value->>1 FROM json_each(?) c " +
      "JOIN accounts a ON a.login_lc = c.value->>0 " +
      "JOIN account_tenants t ON t.id = a.id AND t.tenant = ? " +
      "WHERE true " +
      "ON CONFLICT (id) DO UPDATE SET repos = excluded.repos WHERE repos IS NOT excluded.repos " +
      "RETURNING id",
    params: [
      JSON.stringify(
        counts
          .slice(0, REACH_PAGE)
          .map((c) => [c.login.toLowerCase(), c.repos]),
      ),
      tenant,
    ],
  };
}

/** The newest of each repository's entries (an UPDATE FROM with two rows for one id picks either). */
function newestBy<T extends { id: number }>(
  xs: readonly T[],
  order: (x: T) => number,
): T[] {
  const by = new Map<number, T>();
  for (const x of xs) {
    const had = by.get(x.id);
    if (had === undefined || order(x) > order(had)) by.set(x.id, x);
  }
  return [...by.values()];
}

// ---- operations ----

/**
 * Repository search's facts, from the index consumer, in one batch per call: visibility changes
 * (by event `seq`) and facts (by state `v`); a late change never undoes a newer one.
 */
export async function indexFacts(
  env: object,
  facts: readonly RepoFactsChange[],
  vis: readonly VisibilityChange[] = [],
): Promise<void> {
  if (facts.length === 0 && vis.length === 0) return;
  const visJson = JSON.stringify(
    newestBy(vis, (c) => c.seq).map((c) => [c.id, c.seq, c.public ? 1 : 0]),
  );
  const factsJson = JSON.stringify(
    newestBy(facts, (f) => f.v).map((f) => [
      f.id,
      f.description,
      f.default_branch,
      f.v,
    ]),
  );
  const pushedJson = JSON.stringify(
    facts.flatMap((f) => (f.pushed_at !== null ? [[f.id, f.pushed_at]] : [])),
  );
  await write(env, "accounts", [
    upsertVisQuery(visJson),
    publicizeQuery(visJson),
    privatizeQuery(visJson),
    updateFactsQuery(factsJson),
    updatePushedQuery(pushedJson),
  ] as const);
}

/**
 * The contract's backfill: a tenant's private repositories (≤ FORGET_PAGE ids a call) lose the
 * facts rows written before only public ones had them, unless a `publicized` event since says
 * otherwise. How many went.
 */
export async function forgetFacts(
  env: object,
  ids: readonly number[],
): Promise<number> {
  if (ids.length === 0) return 0;
  const [gone] = await write(env, "accounts", [forgetFactsQuery([...ids])]);
  return gone.length;
}

/**
 * How many repositories accounts reach, from tenant `tenant`'s count (≤ REACH_PAGE logins a call):
 * kept only for accounts whose home is that tenant. An unchanged count writes nothing.
 */
export async function setReach(
  env: object,
  tenant: number,
  counts: readonly { login: string; repos: number }[],
): Promise<void> {
  if (counts.length === 0) return;
  await write(env, "accounts", [setReachQuery(tenant, counts)]);
}
