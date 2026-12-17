// A fact store's writes (program design/directory.md, "facts"): public repositories' search facts
// and accounts' reach, written only by the Tenant's alarm in repo, one coalesced `write()` batch a
// run. Set-based (json_each), so a batch's statements don't grow with its changes. The store is
// derived: a lost write is redone by the next run, and a Tenant can rebuild its rows.
//
// Each repository's row moves forward only: its facts by state_v, its visibility by vis_seq, so a
// late or repeated write can't move it back. The Tenant's writer sends one version for both, its
// Repo stream's epoch × 2³² + seq at the change, which is why one number orders facts and visibility
// alike, across a transfer too. A privatized repository keeps its row, with public = 0 and no description, branch
// or push time, as the mark that stops an older publicize; searches read public = 1 only.

import { write, type Query, type Writer } from "./d1.ts";
import { tokenCount } from "./tokens.ts";

/** What a search result shows of a public repository beyond its text: the Tenant's own entry. */
export interface PublicEntry {
  readonly ownerId: number;
  readonly parentId: number | null;
  readonly updatedAt: number;
  /** The latest push to a ref that isn't a review ref, and who pushed it; null before the first. */
  readonly lastPush: {
    readonly accountId: number | null;
    readonly ref: string;
  } | null;
  readonly refs: number;
  readonly openPulls: number;
  /** Archived (the Tenant's entry's `archived`); a row stored before the store kept it reads false. */
  readonly archived: boolean;
}

/** A repository's facts as its Tenant knows them, with the versions they're from. */
export interface RepoFacts {
  readonly id: number;
  readonly tenant: number;
  /** The owner's login, as displayed. */
  readonly owner: string;
  readonly name: string;
  readonly createdAt: number;
  /** The version these facts are from (the writer sends its stream version, epoch × 2³² + seq). */
  readonly stateV: number;
  /** The version its visibility is from: the same stream version as stateV, from the writer. */
  readonly visSeq: number;
  readonly public: boolean;
  readonly description?: string | undefined;
  readonly defaultBranch?: string | undefined;
  readonly pushedAt?: number | undefined;
  /** Sent only while public, like the description. */
  readonly entry?: PublicEntry | undefined;
}

/** Accounts a Tenant sends to setReach at once. */
export const REACH_PAGE = 100;
/** A Tenant sends an unchanged count again after this long, which refreshes its `at`: a day. */
export const REACH_RESEND_MS = 86_400_000;
/** Ids forgetFacts takes at once. */
export const FORGET_PAGE = 200;
/** pushed_at moves forward only by this much or more (fewer writes to the recency index): an hour. */
export const PUSHED_AT_STEP_MS = 3_600_000;

/** A statement whose rows are `T`. */
const statement = <T>(q: Query<T>): Query<T> => q;

/** More at once than a page allows: refused, never cut. */
function page<T>(xs: readonly T[], max: number): readonly T[] {
  if (xs.length > max)
    throw new RangeError(
      "at most " + String(max) + " at once (asked " + String(xs.length) + ")",
    );
  return xs;
}

/** One entry per repository: its newest facts, its newest visibility and its latest push. */
function merge(xs: readonly RepoFacts[]): RepoFacts[] {
  const by = new Map<number, RepoFacts>();
  for (const x of xs) {
    const had = by.get(x.id);
    if (had === undefined) {
      by.set(x.id, x);
      continue;
    }
    const facts = x.stateV > had.stateV ? x : had;
    const vis = x.visSeq > had.visSeq ? x : had;
    const pushed = Math.max(x.pushedAt ?? -1, had.pushedAt ?? -1);
    by.set(x.id, {
      ...facts,
      visSeq: vis.visSeq,
      public: vis.public,
      pushedAt: pushed < 0 ? undefined : pushed,
    });
  }
  return [...by.values()];
}

// json_each's entries: [id, tenant, owner_lc, name, full_name, created_at, state_v, vis_seq,
// public, description, default_branch, pushed_at, name_tokens, description_tokens, entry], read
// as c.value->>0 .. ->>14. The token counts are the index's own (src/tokens.ts), for fts_stats.
const row = (f: RepoFacts): unknown[] => [
  f.id,
  f.tenant,
  f.owner.toLowerCase(),
  f.name,
  f.owner + "/" + f.name,
  f.createdAt,
  f.stateV,
  f.visSeq,
  f.public ? 1 : 0,
  f.description ?? null,
  f.defaultBranch ?? null,
  f.pushedAt ?? null,
  tokenCount(f.name),
  tokenCount(f.description),
  f.entry === undefined ? null : JSON.stringify(f.entry),
];

/**
 * Visibility by vis_seq. A privatize drops what search shows; a publicize fills it from the
 * snapshot, unless the row already holds newer facts.
 */
function visibilityQuery(json: string): Query<{ id: number }[]> {
  const pub = "c.value->>8 = 1";
  const fill = pub + " AND c.value->>6 >= repo_facts.state_v";
  return {
    sql:
      "UPDATE repo_facts SET vis_seq = c.value->>7, public = c.value->>8, " +
      "description = CASE WHEN " +
      fill +
      " THEN c.value->>9 WHEN " +
      pub +
      " THEN repo_facts.description END, " +
      "default_branch = CASE WHEN " +
      fill +
      " THEN c.value->>10 WHEN " +
      pub +
      " THEN repo_facts.default_branch END, " +
      "description_tokens = CASE WHEN " +
      fill +
      " THEN c.value->>13 WHEN " +
      pub +
      " THEN repo_facts.description_tokens ELSE 0 END, " +
      "entry = CASE WHEN " +
      fill +
      " THEN c.value->>14 WHEN " +
      pub +
      " THEN repo_facts.entry END, " +
      "pushed_at = CASE WHEN " +
      pub +
      " THEN coalesce(c.value->>11, repo_facts.pushed_at) END " +
      "FROM json_each(?) c WHERE repo_facts.id = c.value->>0 AND repo_facts.vis_seq < c.value->>7 " +
      "RETURNING repo_facts.id",
    params: [json],
  };
}

/** Facts by state_v: names and tenant always, description and branch only while public. */
function stateQuery(json: string): Query<{ id: number }[]> {
  return {
    sql:
      "UPDATE repo_facts SET tenant = c.value->>1, owner_lc = c.value->>2, name = c.value->>3, " +
      "full_name = c.value->>4, state_v = c.value->>6, name_tokens = c.value->>12, " +
      "description = CASE WHEN repo_facts.public = 1 THEN c.value->>9 END, " +
      "default_branch = CASE WHEN repo_facts.public = 1 THEN c.value->>10 END, " +
      "description_tokens = CASE WHEN repo_facts.public = 1 THEN c.value->>13 ELSE 0 END, " +
      "entry = CASE WHEN repo_facts.public = 1 THEN c.value->>14 END " +
      "FROM json_each(?) c WHERE repo_facts.id = c.value->>0 AND repo_facts.state_v < c.value->>6 " +
      "RETURNING repo_facts.id",
    params: [json],
  };
}

/** The last push of a public repository, forward only, by PUSHED_AT_STEP_MS or more. */
function pushedQuery(json: string): Query<{ id: number }[]> {
  return {
    sql:
      "UPDATE repo_facts SET pushed_at = c.value->>11 FROM json_each(?) c " +
      "WHERE repo_facts.id = c.value->>0 AND repo_facts.public = 1 AND c.value->>11 IS NOT NULL " +
      "AND (repo_facts.pushed_at IS NULL OR repo_facts.pushed_at <= c.value->>11 - ?) " +
      "RETURNING repo_facts.id",
    params: [json, PUSHED_AT_STEP_MS],
  };
}

/** A public repository the store hasn't seen. A private one gets no row. */
function insertQuery(json: string): Query<{ id: number }[]> {
  return {
    sql:
      "INSERT INTO repo_facts (id, tenant, owner_lc, name, full_name, created_at, state_v, " +
      "vis_seq, public, description, default_branch, pushed_at, name_tokens, description_tokens, entry) " +
      "SELECT c.value->>0, c.value->>1, c.value->>2, c.value->>3, c.value->>4, c.value->>5, " +
      "c.value->>6, c.value->>7, 1, c.value->>9, c.value->>10, c.value->>11, c.value->>12, c.value->>13, c.value->>14 " +
      "FROM json_each(?) c WHERE c.value->>8 = 1 ON CONFLICT (id) DO NOTHING RETURNING id",
    params: [json],
  };
}

/**
 * A Tenant run's repository facts, newest wins (state_v for facts, vis_seq for visibility), in one
 * batch: publicize, privatize, update, then insert what's new. One subrequest; none when empty.
 */
export async function indexFacts(
  w: Writer,
  facts: readonly RepoFacts[],
): Promise<void> {
  if (facts.length === 0) return;
  const json = JSON.stringify(merge(facts).map(row));
  await write(w, [
    visibilityQuery(json),
    stateQuery(json),
    pushedQuery(json),
    insertQuery(json),
  ] as const);
}

/**
 * Drop tenant `tenant`'s rows for these repositories (released ones, or a rebuild's strays); at most
 * FORGET_PAGE ids (RangeError above it). Another tenant's rows are untouched. One subrequest; none
 * when empty. How many went.
 */
export async function forgetFacts(
  w: Writer,
  tenant: number,
  ids: readonly number[],
): Promise<number> {
  if (ids.length === 0) return 0;
  const [gone] = await write(w, [
    statement<{ id: number }[]>({
      sql:
        "DELETE FROM repo_facts WHERE id IN (SELECT value FROM json_each(?)) AND tenant = ? " +
        "RETURNING id",
      params: [JSON.stringify(page(ids, FORGET_PAGE)), tenant],
    }),
  ]);
  return gone.length;
}

/**
 * How many repositories accounts reach, from their home tenant's count at `at`; at most REACH_PAGE
 * (RangeError above it). A count newer than the row's is written when it changed, or as a refresh
 * REACH_RESEND_MS after the last; an unchanged count sooner writes nothing. One subrequest; none
 * when empty. How many rows were written.
 */
export async function setReach(
  w: Writer,
  tenant: number,
  counts: readonly { id: number; repos: number }[],
  at = Date.now(),
): Promise<number> {
  if (counts.length === 0) return 0;
  const [written] = await write(w, [
    statement<{ id: number }[]>({
      sql:
        "INSERT INTO account_reach (id, tenant, repos, at) " +
        "SELECT c.value->>0, ?, c.value->>1, ? FROM json_each(?) c WHERE true " +
        "ON CONFLICT (id) DO UPDATE SET tenant = excluded.tenant, repos = excluded.repos, at = excluded.at " +
        "WHERE excluded.at > account_reach.at AND (account_reach.repos != excluded.repos " +
        "OR account_reach.tenant != excluded.tenant OR excluded.at - account_reach.at >= ?) " +
        "RETURNING id",
      params: [
        tenant,
        at,
        JSON.stringify(page(counts, REACH_PAGE).map((c) => [c.id, c.repos])),
        REACH_RESEND_MS,
      ],
    }),
  ]);
  return written.length;
}
