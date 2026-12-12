// Repository and commit search inside the Search DO: one row table and one FTS5 table per kind
// (projects/search/notebooks/metadata.md). Issues and reviews add a pair the same way.
import type { MetaQuery, Range } from "./metaquery";

// Frozen: version 1 of the Search DO's migrations (search/do.ts).
// Change these tables with a new migration there, never here (src/migrate.ts, docs/UPGRADING.md).
export const META_SCHEMA = `
  CREATE TABLE IF NOT EXISTS repos (
    repo TEXT PRIMARY KEY, owner TEXT NOT NULL, name TEXT NOT NULL, description TEXT,
    default_branch TEXT, created_at INTEGER NOT NULL, pushed_at INTEGER
  );
  CREATE VIRTUAL TABLE IF NOT EXISTS repos_fts USING fts5(name, description, content='', contentless_delete=1);
  CREATE TABLE IF NOT EXISTS commits (
    repo TEXT NOT NULL, sha TEXT NOT NULL, message TEXT NOT NULL,
    author_name TEXT, author_email TEXT, author_date INTEGER,
    committer_name TEXT, committer_email TEXT, committer_date INTEGER,
    parents TEXT NOT NULL, PRIMARY KEY (repo, sha)
  );
  CREATE INDEX IF NOT EXISTS commits_by_date ON commits (repo, committer_date);
  CREATE VIRTUAL TABLE IF NOT EXISTS commits_fts USING fts5(message, content='', contentless_delete=1);
  -- cursor: the walk's frontier, a JSON array of commit ids (search/do.ts, addCommitPage).
  CREATE TABLE IF NOT EXISTS commit_walk (
    repo TEXT PRIMARY KEY, indexed_tip TEXT, walk_tip TEXT, cursor TEXT
  );
`;

export interface RepoRow {
  /** The repository's id (the merge's tie-break). */
  id?: number;
  repo: string;
  owner: string;
  name: string;
  description: string | null;
  default_branch: string | null;
  created_at: number;
  pushed_at: number | null;
}

export interface Sig {
  name: string;
  email: string;
  at: number;
}
export interface EngineCommit {
  oid: string;
  parents: string[];
  author: Sig;
  committer: Sig;
  message: string;
}

export interface CommitRow {
  repo: string;
  sha: string;
  message: string;
  author_name: string;
  author_email: string;
  author_date: number;
  committer_name: string;
  committer_email: string;
  committer_date: number;
  parents: string[];
}

export interface Search {
  /** Readable repositories (null: all, for administrators), already intersected with repo:. */
  readable: string[] | null;
  /** Issue search only: the repositories whose pull requests may be read (`readable` is for issues). */
  readablePulls?: string[] | null;
  q: MetaQuery;
  sort: string | null;
  order: "asc" | "desc";
  offset: number;
  limit: number;
}

export function upsertRepo(sql: SqlStorage, r: RepoRow): void {
  const old = sql.exec<{ rowid: number; created_at: number }>("SELECT rowid, created_at FROM repos WHERE repo = ?", r.repo).toArray()[0];
  if (old) {
    sql.exec(
      "UPDATE repos SET owner = ?, name = ?, description = ?, default_branch = COALESCE(?, default_branch), pushed_at = COALESCE(?, pushed_at) WHERE rowid = ?",
      r.owner, r.name, r.description, r.default_branch, r.pushed_at, old.rowid,
    );
    sql.exec("DELETE FROM repos_fts WHERE rowid = ?", old.rowid);
    sql.exec("INSERT INTO repos_fts (rowid, name, description) VALUES (?, ?, ?)", old.rowid, r.name, r.description ?? "");
    return;
  }
  sql.exec(
    "INSERT INTO repos (repo, owner, name, description, default_branch, created_at, pushed_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    r.repo, r.owner, r.name, r.description, r.default_branch, r.created_at, r.pushed_at,
  );
  const rowid = sql.exec<{ id: number }>("SELECT last_insert_rowid() AS id").one().id;
  sql.exec("INSERT INTO repos_fts (rowid, name, description) VALUES (?, ?, ?)", rowid, r.name, r.description ?? "");
}

/** Insert a page of commits (ignoring known ones); returns how many were new. */
/** Insert `commits` (those already there are skipped); returns the ones that were new. */
export function addCommits(sql: SqlStorage, repo: string, commits: EngineCommit[]): EngineCommit[] {
  const added: EngineCommit[] = [];
  for (const c of commits) {
    const w = sql.exec(
      `INSERT OR IGNORE INTO commits (repo, sha, message, author_name, author_email, author_date, committer_name, committer_email, committer_date, parents)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      repo, c.oid, c.message, c.author.name, c.author.email, c.author.at, c.committer.name, c.committer.email, c.committer.at, JSON.stringify(c.parents),
    ).rowsWritten;
    if (!w) continue;
    added.push(c);
    const rowid = sql.exec<{ id: number }>("SELECT last_insert_rowid() AS id").one().id;
    sql.exec("INSERT INTO commits_fts (rowid, message) VALUES (?, ?)", rowid, c.message);
  }
  return added;
}

function where(s: Search, alias: string, extra: string[], args: unknown[]): string {
  const w = [...extra];
  if (s.readable && s.readablePulls === undefined) {
    w.push(`${alias}.repo IN (SELECT value FROM json_each(?))`);
    args.push(JSON.stringify(s.readable));
  }
  if (s.q.owners) {
    w.push(`${alias}.repo IN (SELECT repo FROM repos WHERE owner IN (SELECT value FROM json_each(?)))`);
    args.push(JSON.stringify(s.q.owners));
  }
  for (const [col, r] of Object.entries(s.q.ranges) as [string, Range][]) {
    if (r.lo !== null) (w.push(`${alias}.${col} >= ?`), args.push(r.lo));
    if (r.hi !== null) (w.push(`${alias}.${col} < ?`), args.push(r.hi));
  }
  for (const [col, vals] of Object.entries(s.q.eq)) {
    const one = (v: string): string => {
      if (col === "sha") return (args.push(`${v}%`), `${alias}.sha LIKE ?`);
      if (col === "author" || col === "committer")
        return (args.push(v, v), `(lower(${alias}.${col}_name) = ? OR lower(${alias}.${col}_email) = ?)`);
      return (args.push(v), `lower(${alias}.${col}) = ?`);
    };
    w.push(`(${vals.map(one).join(" OR ")})`);
  }
  if (s.q.merge !== null) w.push(`json_array_length(${alias}.parents) ${s.q.merge ? ">" : "<="} 1`);
  return w.length ? `WHERE ${w.join(" AND ")}` : "";
}

/** One page of a kind's search, and the total. */
export function run<T>(
  sql: SqlStorage, s: Search, table: string, fts: string, columns: string, sortable: Record<string, string>, fallback: string,
  extra: (args: unknown[]) => string[] = () => [],
) {
  const args: unknown[] = [];
  const join = s.q.match ? `JOIN ${fts} f ON f.rowid = t.rowid AND ${fts} MATCH ?` : "";
  if (s.q.match) args.push(s.q.match);
  const w = where(s, "t", extra(args), args);
  const total = sql.exec<{ n: number }>(`SELECT count(*) AS n FROM ${table} t ${join} ${w}`, ...args).one().n;
  const dir = s.order === "asc" ? "ASC" : "DESC";
  const order = s.sort && sortable[s.sort] ? `t.${sortable[s.sort]} ${dir}` : s.q.match ? `f.rank ${s.order === "asc" ? "DESC" : "ASC"}` : `t.${fallback} ${dir}`;
  const score = s.q.match ? "-f.rank" : "1.0";
  const rows = sql
    .exec<T & { score: number }>(`SELECT ${columns}, ${score} AS score FROM ${table} t ${join} ${w} ORDER BY ${order}, t.rowid LIMIT ? OFFSET ?`, ...args, s.limit, s.offset)
    .toArray();
  return { total, rows };
}

export function searchRepos(sql: SqlStorage, s: Search) {
  return run<RepoRow>(sql, s, "repos", "repos_fts", "t.*", { updated: "pushed_at" }, "pushed_at");
}

export function searchCommits(sql: SqlStorage, s: Search) {
  const r = run<Omit<CommitRow, "parents"> & { parents: string }>(sql, s, "commits", "commits_fts", "t.*", { "author-date": "author_date", "committer-date": "committer_date" }, "committer_date");
  return { total: r.total, rows: r.rows.map((x) => ({ ...x, parents: JSON.parse(x.parents) as string[] })) };
}
