// Repository search over DB_ACCOUNTS (projects/platform/notebooks/search.md, S2): the Registry's
// repos and repo_facts, mirrored, with repos_fts over name and description
// (migrations/d1-accounts/0002-repos-fts.sql). One batch (one subrequest): a bounded count and a
// page. Over the whole directory (a site administrator's search) every query walks an index, at
// most DIRECTORY_WALK rows (issue admin-repo-search-scans-directory): by recency
// (repo_recency, migrations/d1-accounts/0010-recency.sql), by owner, or the newest matches of the
// text. What the walk leaves out, and a count past SEARCH_RESULTS, say so (`incomplete`).
import { ownValue } from "../own";
import { batch, type Query } from "../d1";
import type { RepoRow, Search } from "./meta";

/** Directory rows one search looks at, at most; past them the answer is incomplete. */
export const DIRECTORY_WALK = 5_000;
/** Matches counted, at most: GitHub's 1,000 search results (search/metaapi.ts MAX_RESULTS). */
export const SEARCH_RESULTS = 1_000;

/** Sortable fields (GitHub's `sort`), by column; the rest fall back to best match or pushed_at. */
const SORTS: Record<string, string> = {
  updated: "coalesce(f.pushed_at, r.created_at)",
};
/** Range qualifiers' columns (search/metaquery.ts REPO_FIELDS). */
const RANGES: Record<string, string> = {
  pushed_at: "f.pushed_at",
  created_at: "r.created_at",
};

type Row = RepoRow & { score: number };

/** The count and page queries for `s` (exported for tests). */
export function reposQueries(
  s: Search,
): [Query<{ n: number; walked: number }[]>, Query<Row[]>] {
  // Qualifiers past the text: the same for every path.
  const w: string[] = [];
  const wArgs: unknown[] = [];
  if (s.q.owners !== undefined) {
    w.push("lower(r.owner) IN (SELECT lower(value) FROM json_each(?))");
    wArgs.push(JSON.stringify(s.q.owners));
  }
  for (const [col, r] of Object.entries(s.q.ranges)) {
    const c = RANGES[col];
    if (c === undefined) continue;
    if (r.lo !== undefined) {
      w.push(`${c} >= ?`);
      wArgs.push(r.lo);
    }
    if (r.hi !== undefined) {
      w.push(`${c} < ?`);
      wArgs.push(r.hi);
    }
  }
  const dir = s.order === "asc" ? "ASC" : "DESC";
  const sorted = s.sort !== undefined ? ownValue(SORTS, s.sort) : undefined;
  const match = s.q.match;
  const order =
    sorted !== undefined
      ? `${sorted} ${dir}`
      : match !== undefined
        ? `x.rank ${s.order === "asc" ? "DESC" : "ASC"}`
        : `coalesce(f.pushed_at, r.created_at) ${dir}`;
  const cols = `r.id, r.handle AS repo, r.owner, r.name, f.description, f.default_branch, r.created_at, f.pushed_at, ${match !== undefined ? "-x.rank" : "1.0"} AS score`;
  const where = (more: string[]) =>
    more.length + w.length > 0 ? `WHERE ${[...more, ...w].join(" AND ")}` : "";
  // The walk (`cand`, ≤ DIRECTORY_WALK ids) and the rows it reaches, by primary key.
  let cand: string;
  let candArgs: unknown[];
  let from: string;
  let fromArgs: unknown[];
  if (s.readable !== "all") {
    // Named repositories (≤ 5, each authorized): by handle.
    cand =
      "SELECT id FROM repos WHERE handle IN (SELECT value FROM json_each(?))";
    candArgs = [JSON.stringify(s.readable)];
  } else if (match !== undefined)
  // The newest DIRECTORY_WALK matches, by rowid; ranked among themselves below.
  {
    cand =
      "SELECT rowid AS id FROM repos_fts WHERE repos_fts MATCH ? ORDER BY rowid DESC LIMIT ?";
    candArgs = [match, DIRECTORY_WALK];
  } else if (s.q.owners !== undefined) {
    cand =
      "SELECT id FROM repos WHERE lower(owner) IN (SELECT lower(value) FROM json_each(?)) LIMIT ?";
    candArgs = [JSON.stringify(s.q.owners), DIRECTORY_WALK];
  } else {
    cand = `SELECT id FROM repo_recency ORDER BY at ${dir}, id ${dir} LIMIT ?`;
    candArgs = [DIRECTORY_WALK];
  }
  if (match !== undefined) {
    from = `FROM repos_fts x CROSS JOIN repo_facts f ON f.id = x.rowid CROSS JOIN repos r ON r.id = f.id ${where(
      ["repos_fts MATCH ?", "x.rowid IN (SELECT id FROM cand)"],
    )}`;
    fromArgs = [match, ...wArgs];
  } else {
    from = `FROM cand c CROSS JOIN repo_facts f ON f.id = c.id CROSS JOIN repos r ON r.id = c.id ${where([])}`;
    fromArgs = wArgs;
  }
  const withCand = `WITH cand AS (${cand})`;
  return [
    {
      sql: `${withCand} SELECT (SELECT count(*) FROM (SELECT 1 ${from} LIMIT ?)) AS n, (SELECT count(*) FROM cand) AS walked`,
      params: [...candArgs, ...fromArgs, SEARCH_RESULTS + 1],
    },
    {
      sql: `${withCand} SELECT ${cols}
            ${from} ORDER BY ${order}, f.id LIMIT ? OFFSET ?`,
      params: [...candArgs, ...fromArgs, s.limit, s.offset],
    },
  ];
}

/**
 * One page of repository search, and its total, at most SEARCH_RESULTS. `incomplete`: the total
 * was capped, or the walk stopped before the directory did where that could leave matches out
 * (a text, an owner or a range; by recency alone the first SEARCH_RESULTS are exact). One D1 batch.
 */
export async function searchRepos(
  env: object,
  s: Search,
): Promise<{ total: number; rows: Row[]; incomplete: boolean }> {
  const [count, rows] = await batch(env, "accounts", reposQueries(s));
  const n = count[0]?.n ?? 0;
  const walked = count[0]?.walked ?? 0;
  const filtered =
    s.q.match !== undefined ||
    s.q.owners !== undefined ||
    Object.keys(s.q.ranges).length > 0;
  return {
    total: Math.min(n, SEARCH_RESULTS),
    rows,
    incomplete:
      n > SEARCH_RESULTS ||
      (s.readable === "all" && filtered && walked >= DIRECTORY_WALK),
  };
}
