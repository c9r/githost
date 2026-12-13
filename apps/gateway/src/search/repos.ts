// Repository search over DB_ACCOUNTS (projects/platform/notebooks/search.md, S2): the Registry's
// repos and repo_facts, mirrored, with repos_fts over name and description
// (migrations/d1-accounts/0002-repos-fts.sql). One batch (one subrequest): the total and a page.
import { ownValue } from "../own";
import { batch, type Query } from "../d1";
import type { RepoRow, Search } from "./meta";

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
): [Query<{ n: number }[]>, Query<Row[]>] {
  const args: unknown[] = [];
  const join =
    s.q.match !== undefined
      ? "JOIN repos_fts x ON x.rowid = f.id AND repos_fts MATCH ?"
      : "";
  if (s.q.match !== undefined) args.push(s.q.match);
  const w: string[] = [];
  if (s.readable !== "all") {
    w.push("r.handle IN (SELECT value FROM json_each(?))");
    args.push(JSON.stringify(s.readable));
  }
  if (s.q.owners !== undefined) {
    w.push("lower(r.owner) IN (SELECT lower(value) FROM json_each(?))");
    args.push(JSON.stringify(s.q.owners));
  }
  for (const [col, r] of Object.entries(s.q.ranges)) {
    const c = RANGES[col];
    if (c === undefined) continue;
    if (r.lo !== undefined) {
      w.push(`${c} >= ?`);
      args.push(r.lo);
    }
    if (r.hi !== undefined) {
      w.push(`${c} < ?`);
      args.push(r.hi);
    }
  }
  const from = `FROM repo_facts f JOIN repos r ON r.id = f.id ${join} ${w.length > 0 ? `WHERE ${w.join(" AND ")}` : ""}`;
  const dir = s.order === "asc" ? "ASC" : "DESC";
  const sorted = s.sort !== undefined ? ownValue(SORTS, s.sort) : undefined;
  const order =
    sorted !== undefined
      ? `${sorted} ${dir}`
      : s.q.match !== undefined
        ? `x.rank ${s.order === "asc" ? "DESC" : "ASC"}`
        : `coalesce(f.pushed_at, r.created_at) ${dir}`;
  return [
    { sql: `SELECT count(*) AS n ${from}`, params: args },
    {
      sql: `SELECT r.id, r.handle AS repo, r.owner, r.name, f.description, f.default_branch, r.created_at, f.pushed_at, ${s.q.match !== undefined ? "-x.rank" : "1.0"} AS score
            ${from} ORDER BY ${order}, f.id LIMIT ? OFFSET ?`,
      params: [...args, s.limit, s.offset],
    },
  ];
}

/** One page of repository search, and the total. One D1 batch. */
export async function searchRepos(
  env: object,
  s: Search,
): Promise<{ total: number; rows: Row[] }> {
  const [count, rows] = await batch(env, "accounts", reposQueries(s));
  return { total: count[0]?.n ?? 0, rows };
}
