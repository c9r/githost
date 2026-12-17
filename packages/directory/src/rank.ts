// Repository search ranked across every fact store (program notebooks/search-ranking.md, "Reads").
// Three pieces, each pure but the leaf's one batch:
//
// - leafSearch: one store's answer in one D1 batch (one subrequest): its public corpus statistics,
//   each query term's document frequency, its count of matches, and its top K candidates among the
//   newest WALK matches (exact names, then local bm25), with their text. That cut, by the store's
//   own statistics, is the one approximation; none with one store.
// - combine: answers summed on the way up a tree: statistics added, candidates taken once by id,
//   ordered as the root orders them over the summed statistics, and cut back to K.
// - rank: the root's order. Each candidate is scored with BM25 as FTS5 computes it (k1 1.2, b 0.75,
//   name and description unweighted), fed the summed statistics, so the order is the one a single
//   index over every store would give. Term frequencies come from the candidate's own text through
//   the stores' tokenizer (tokens.ts). The exact name ranks first, as GitHub's does.

import { batch, type Query, type Reads } from "./d1.ts";
import type { PublicEntry } from "./facts.ts";
import { tokenize } from "./tokens.ts";

/** Matches one store looks at, newest first, as main's DIRECTORY_WALK; past them it's incomplete. */
export const WALK = 5_000;
/** Results a search reaches at most: GitHub's 1,000. */
export const MAX_RESULTS = 1_000;
/** Matches counted, at most: one past MAX_RESULTS says there are more. */
export const COUNT_CAP = MAX_RESULTS + 1;
/** Distinct terms a query uses at most; more are refused, never cut. */
export const MAX_TERMS = 16;
/** FTS5's bm25 constants. */
const K1 = 1.2;
const B = 0.75;

/** What narrows a search, as the Tenant's directory search reads it (directory-narrow.ts). */
export interface RankNarrow {
  readonly in?: "name" | "description" | undefined;
  /** An owner's login, any case. */
  readonly owner?: string | undefined;
  /** Pushed between, inclusive; null for an open side. */
  readonly pushed?:
    | { readonly min: number | null; readonly max: number | null }
    | undefined;
}

export type RankSort = "best" | "updated";

export interface RankQuery {
  readonly q: string;
  readonly narrow: RankNarrow;
  /** Candidates each store sends up: the page's end (offset + limit), at most MAX_RESULTS. */
  readonly k: number;
  readonly sort: RankSort;
}

/** Corpus statistics: public documents, tokens a column, and each term's document frequency. */
export interface RankStats {
  readonly docs: number;
  readonly nameTokens: number;
  readonly descriptionTokens: number;
  /** [term, documents holding it], one entry a distinct term. */
  readonly df: readonly (readonly [string, number])[];
}

export interface RankCandidate {
  readonly id: number;
  readonly tenant: number;
  readonly fullName: string;
  readonly name: string;
  readonly description: string | null;
  readonly defaultBranch: string | null;
  readonly pushedAt: number | null;
  readonly createdAt: number;
  /** What a result shows beyond its text; null for a row written before the store kept it. */
  readonly entry: PublicEntry | null;
  /** Its order in its store: bm25 (lower first) for best match, push time (higher first) for updated. */
  readonly local: number;
}

export interface RankAnswer {
  readonly stats: RankStats;
  readonly candidates: readonly RankCandidate[];
  /** Matches counted, at most COUNT_CAP. */
  readonly count: number;
  /** A store's walk stopped before its matches did, or the count passed MAX_RESULTS. */
  readonly incomplete: boolean;
}

export interface RankedRepo extends RankCandidate {
  /** Its global BM25 score, higher first (0 under sort=updated). */
  readonly score: number;
}

/** No statistics and no candidates: a store with nothing, or a query with no terms. */
export const EMPTY: RankAnswer = {
  stats: { docs: 0, nameTokens: 0, descriptionTokens: 0, df: [] },
  candidates: [],
  count: 0,
  incomplete: false,
};

/** The query's terms as the stores index them, in order, repeats kept (each is its own phrase). */
export function termsOf(q: string): string[] {
  const terms = tokenize(q);
  if (new Set(terms).size > MAX_TERMS)
    throw new RangeError("at most " + String(MAX_TERMS) + " terms");
  return terms;
}

/** The FTS5 expression for `terms`: each a quoted phrase, all required, in one column if narrowed. */
function matchOf(terms: readonly string[], column: RankNarrow["in"]): string {
  const phrases = terms.map((t) => '"' + t + '"').join(" ");
  return column === undefined
    ? phrases
    : "{" + column + "} : (" + phrases + ")";
}

/** The narrowing's conditions over repo_facts `f`, and their parameters. */
function narrowOf(n: RankNarrow): { sql: string; params: unknown[] } {
  const where: string[] = ["f.public = 1"];
  const params: unknown[] = [];
  if (n.owner !== undefined) {
    where.push("f.owner_lc = ?");
    params.push(n.owner.toLowerCase());
  }
  if (n.pushed !== undefined && n.pushed.min !== null) {
    where.push("f.pushed_at >= ?");
    params.push(n.pushed.min);
  }
  if (n.pushed !== undefined && n.pushed.max !== null) {
    where.push("f.pushed_at <= ?");
    params.push(n.pushed.max);
  }
  return { sql: where.join(" AND "), params };
}

/** One store's statements for `query`'s `terms` (exported for tests). */
export function leafQueries(
  query: RankQuery,
  terms: readonly string[],
): [
  Query<{ docs: number; nameTokens: number; descriptionTokens: number }[]>,
  Query<{ term: string; doc: number }[]>,
  Query<{ n: number; walked: number }[]>,
  Query<(Omit<RankCandidate, "entry"> & { entry: string | null })[]>,
] {
  const distinct = [...new Set(terms)];
  const column = query.narrow.in;
  const one =
    column === undefined
      ? "SELECT term, doc FROM repos_fts_v WHERE term = ?"
      : "SELECT term, doc FROM repos_fts_c WHERE term = ? AND col = ?";
  const match = matchOf(terms, column);
  const narrow = narrowOf(query.narrow);
  const cand =
    "WITH cand AS (SELECT rowid AS id FROM repos_fts WHERE repos_fts MATCH ? ORDER BY rowid DESC LIMIT ?) ";
  const from =
    "FROM repos_fts x CROSS JOIN repo_facts f ON f.id = x.rowid " +
    "WHERE repos_fts MATCH ? AND x.rowid IN (SELECT id FROM cand) AND " +
    narrow.sql;
  const order =
    query.sort === "best"
      ? "x.rank AS local " +
        from +
        " ORDER BY lower(f.name) = ? DESC, x.rank, f.id"
      : "coalesce(f.pushed_at, 0) AS local " +
        from +
        " ORDER BY coalesce(f.pushed_at, 0) DESC, f.id";
  return [
    {
      sql:
        "SELECT docs, name_tokens AS nameTokens, description_tokens AS descriptionTokens " +
        "FROM fts_stats",
      params: [],
    },
    {
      sql: distinct.map(() => one).join(" UNION ALL "),
      params: distinct.flatMap((t) =>
        column === undefined ? [t] : [t, column],
      ),
    },
    {
      sql:
        cand +
        "SELECT (SELECT count(*) FROM (SELECT 1 " +
        from +
        " LIMIT ?)) AS n, (SELECT count(*) FROM (SELECT 1 FROM repos_fts WHERE repos_fts MATCH ? " +
        "ORDER BY rowid DESC LIMIT ?)) AS walked",
      params: [
        match,
        WALK,
        match,
        ...narrow.params,
        COUNT_CAP,
        match,
        WALK + 1,
      ],
    },
    {
      sql:
        cand +
        "SELECT f.id, f.tenant, f.full_name AS fullName, f.name, f.description, " +
        "f.default_branch AS defaultBranch, f.pushed_at AS pushedAt, f.created_at AS createdAt, f.entry, " +
        order +
        " LIMIT ?",
      params: [
        match,
        WALK,
        match,
        ...narrow.params,
        ...(query.sort === "best" ? [exactOf(query.q)] : []),
        query.k,
      ],
    },
  ];
}

/** One store's answer to `query`, in one batch (one subrequest); none for a query with no terms. */
export async function leafSearch(
  r: Reads,
  query: RankQuery,
): Promise<RankAnswer> {
  const terms = termsOf(query.q);
  if (terms.length === 0) return EMPTY;
  const [stats, df, count, candidates] = await batch(
    r,
    leafQueries(query, terms),
  );
  const s = stats[0];
  const n = count[0];
  return {
    stats: {
      docs: s?.docs ?? 0,
      nameTokens: s?.nameTokens ?? 0,
      descriptionTokens: s?.descriptionTokens ?? 0,
      df: df.map((d): readonly [string, number] => [d.term, d.doc]),
    },
    candidates: candidates.map((c) => ({ ...c, entry: entryOf(c.entry) })),
    count: n?.n ?? 0,
    incomplete: (n?.walked ?? 0) > WALK || (n?.n ?? 0) > MAX_RESULTS,
  };
}

/** The first comparison that isn't a tie, else the last. */
function then(...order: readonly number[]): number {
  for (const c of order) if (c !== 0) return c;
  return 0;
}

/** Updated's order: the newest push first (local holds it), then the lower id. */
const byPush = (a: RankCandidate, b: RankCandidate): number =>
  then(b.local - a.local, a.id - b.id);

/**
 * Answers from several stores as one: statistics summed, candidates taken once by id (a repository
 * mid-move can be in two), ordered as the root orders them over the summed statistics and cut to
 * `query.k`, the count summed to COUNT_CAP.
 */
export function combine(
  query: RankQuery,
  answers: readonly RankAnswer[],
): RankAnswer {
  const df = new Map<string, number>();
  let docs = 0;
  let nameTokens = 0;
  let descriptionTokens = 0;
  let count = 0;
  let incomplete = false;
  const seen = new Set<number>();
  const candidates: RankCandidate[] = [];
  for (const a of answers) {
    docs += a.stats.docs;
    nameTokens += a.stats.nameTokens;
    descriptionTokens += a.stats.descriptionTokens;
    for (const [term, n] of a.stats.df) df.set(term, (df.get(term) ?? 0) + n);
    count += a.count;
    incomplete ||= a.incomplete;
    for (const c of a.candidates)
      if (!seen.has(c.id)) {
        seen.add(c.id);
        candidates.push(c);
      }
  }
  const stats: RankStats = {
    docs,
    nameTokens,
    descriptionTokens,
    df: [...df],
  };
  return {
    stats,
    candidates: ordered(query, stats, candidates)
      .slice(0, query.k)
      .map(({ score: _score, ...c }) => c),
    count: Math.min(count, COUNT_CAP),
    incomplete: incomplete || count > MAX_RESULTS,
  };
}

/** How many times `term` occurs in `tokens`. */
const occurrences = (tokens: readonly string[], term: string): number =>
  tokens.reduce((n, t) => (t === term ? n + 1 : n), 0);

/**
 * A candidate's BM25 score as FTS5's bm25() computes it, made positive (higher is better), from
 * the global statistics: each phrase's IDF (FTS5's floor of 1e-6 for a term in half or more of the
 * documents) times its saturated frequency, normalized by the document's length over the average.
 */
export function bm25(
  terms: readonly string[],
  column: RankNarrow["in"],
  stats: RankStats,
  c: Pick<RankCandidate, "name" | "description">,
): number {
  const name = tokenize(c.name);
  const description = tokenize(c.description ?? "");
  const length = name.length + description.length;
  const avgdl = (stats.nameTokens + stats.descriptionTokens) / stats.docs;
  const df = new Map(stats.df);
  let score = 0;
  for (const term of terms) {
    const hits = df.get(term) ?? 0;
    const raw = Math.log((stats.docs - hits + 0.5) / (hits + 0.5));
    const idf = raw <= 0 ? 1e-6 : raw;
    const tf =
      (column === "description" ? 0 : occurrences(name, term)) +
      (column === "name" ? 0 : occurrences(description, term));
    score +=
      idf * ((tf * (K1 + 1)) / (tf + K1 * (1 - B + (B * length) / avgdl)));
  }
  return score;
}

/**
 * The page [offset, offset + limit) of `answer`, the root's combined answer to `query`. Best match:
 * the exact name first, then the global BM25 score, then the lower id. Updated: the newest push
 * first, then the lower id.
 */
export function rank(
  query: RankQuery,
  answer: RankAnswer,
  offset: number,
  limit: number,
): RankedRepo[] {
  return ordered(query, answer.stats, answer.candidates).slice(
    offset,
    offset + limit,
  );
}

/** The exact name as the Tenant's tiers read it (directory-narrow.ts searchTier): the query's words, lowercased, single-spaced. */
function exactOf(q: string): string {
  return q
    .toLowerCase()
    .split(/\s+/)
    .filter((w) => w !== "")
    .join(" ");
}

/**
 * Candidates in the root's order over `stats`. Best match: the exact name first, then BM25 over
 * `stats`, then the lower id. Updated: the newest push first, then the lower id. A tree node orders
 * by its subtree's summed statistics before it cuts, so a candidate's place never rests on another
 * store's local scores, and an exact name is never cut ahead of a scored one.
 */
function ordered(
  query: RankQuery,
  stats: RankStats,
  candidates: readonly RankCandidate[],
): RankedRepo[] {
  if (query.sort === "updated")
    return [...candidates].sort(byPush).map((c) => ({ ...c, score: 0 }));
  const terms = termsOf(query.q);
  const exact = exactOf(query.q);
  const scored = candidates.map((c) => ({
    ...c,
    score: bm25(terms, query.narrow.in, stats, c),
    exact: c.name.toLowerCase() === exact ? 1 : 0,
  }));
  scored.sort((a, b) =>
    then(b.exact - a.exact, b.score - a.score, a.id - b.id),
  );
  return scored.map(({ exact: _exact, ...c }) => c);
}

const isInt = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v);

/** A stored entry, read back; null for none, or for one that isn't what the writer writes. */
function entryOf(text: string | null): PublicEntry | null {
  if (text === null) return null;
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    // One bad row is one result short, never a whole store's answer.
    return null;
  }
  if (typeof v !== "object" || v === null) return null;
  const ownerId: unknown = Reflect.get(v, "ownerId");
  const parentId: unknown = Reflect.get(v, "parentId");
  const updatedAt: unknown = Reflect.get(v, "updatedAt");
  const lastPush: unknown = Reflect.get(v, "lastPush");
  const refs: unknown = Reflect.get(v, "refs");
  const openPulls: unknown = Reflect.get(v, "openPulls");
  const archived: unknown = Reflect.get(v, "archived");
  if (
    !isInt(ownerId) ||
    !(parentId === null || isInt(parentId)) ||
    !isInt(updatedAt) ||
    !isInt(refs) ||
    !isInt(openPulls) ||
    !(archived === undefined || typeof archived === "boolean")
  )
    return null;
  let push: PublicEntry["lastPush"] = null;
  if (typeof lastPush === "object" && lastPush !== null) {
    const accountId: unknown = Reflect.get(lastPush, "accountId");
    const ref: unknown = Reflect.get(lastPush, "ref");
    if (typeof ref !== "string" || !(accountId === null || isInt(accountId)))
      return null;
    push = { accountId, ref };
  }
  // Absent from a row written before the store kept it: not archived, as the Tenant's default.
  return {
    ownerId,
    parentId,
    updatedAt,
    lastPush: push,
    refs,
    openPulls,
    archived: archived ?? false,
  };
}
