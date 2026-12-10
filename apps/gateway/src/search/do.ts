import { DurableObject } from "cloudflare:workers";
import type { IssueDoc } from "../issues/search";
import { ISSUE_SCHEMA, searchIssues, upsertIssues } from "./issues";
import { addCommits, type EngineCommit, META_SCHEMA, type RepoRow, type Search as MetaSearch, searchCommits, searchRepos, upsertRepo } from "./meta";

/** One index segment, as the engine reports it. `key` is the full R2 key, `search/<repo>/<name>.seg`. */
export interface Segment {
  key: string;
  docs: number;
  bytes: number;
}

/** A repository's code index: the default branch at commit `indexed`, as at most 8 segments. */
export interface Manifest {
  repo: string;
  indexed: string;
  segments: Segment[];
  updatedAt: number;
  stats: Record<string, number> | null;
}

/** Superseded segments stay in R2 this long, so a query already reading them finishes. */
export const GRACE_MS = 15 * 60 * 1000;
/** R2's batched delete takes at most 1000 keys. */
const DELETE_MAX = 1000;

/**
 * The Search Durable Object, a singleton (`idFromName("search")`): every repository's code
 * index manifest, so a cross-repository query reads a page of manifests in one call. Manifest
 * swaps are compare-and-swap on `indexed`. Later it also holds FTS5 tables for repositories,
 * issues, reviews and commits (projects/search/notebooks/design.md).
 */
/** Rows per table one dropRepo() call deletes. */
const DROP_PAGE = 2000;

export class Search extends DurableObject {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env as never);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS code_index (
        repo TEXT PRIMARY KEY, indexed TEXT NOT NULL, segments TEXT NOT NULL,
        updated_at INTEGER NOT NULL, stats TEXT
      );
      CREATE TABLE IF NOT EXISTS garbage (key TEXT PRIMARY KEY, at INTEGER NOT NULL);
    `);
    this.sql.exec(META_SCHEMA);
    this.sql.exec(ISSUE_SCHEMA);
  }

  private row(r: { repo: string; indexed: string; segments: string; updated_at: number; stats: string | null }): Manifest {
    return { repo: r.repo, indexed: r.indexed, segments: JSON.parse(r.segments) as Segment[], updatedAt: r.updated_at, stats: r.stats ? JSON.parse(r.stats) : null };
  }

  manifest(repo: string): Manifest | null {
    return this.manifests([repo])[0] ?? null;
  }

  /** The manifests of the indexed repositories among `repos` (at most a page of them). */
  manifests(repos: string[]): Manifest[] {
    if (!repos.length) return [];
    return this.sql
      .exec<{ repo: string; indexed: string; segments: string; updated_at: number; stats: string | null }>(
        `SELECT * FROM code_index WHERE repo IN (${repos.map(() => "?").join(",")}) ORDER BY repo`,
        ...repos,
      )
      .toArray()
      .map((r) => this.row(r));
  }

  /**
   * For a query: the manifests of `repos`, and which of the rest are known to be empty (created,
   * nothing pushed), so only repositories really waiting for their index are reported.
   */
  codeIndex(repos: string[]): { manifests: Manifest[]; empty: string[] } {
    if (!repos.length) return { manifests: [], empty: [] };
    const empty = this.sql
      .exec<{ repo: string }>(
        `SELECT repo FROM repos WHERE pushed_at IS NULL AND repo IN (${repos.map(() => "?").join(",")})`,
        ...repos,
      )
      .toArray()
      .map((r) => r.repo);
    return { manifests: this.manifests(repos), empty };
  }

  /**
   * Replace `repo`'s manifest if it is still at `expected` (null: not indexed yet). On success
   * the segments it no longer lists (`drop`) become garbage; on failure the new segments
   * (`fresh`) do, since nothing will ever reference them. Returns the garbage now past its
   * grace period, which the caller deletes from R2 in one batched delete.
   */
  swap(
    repo: string,
    expected: string | null,
    next: { indexed: string; segments: Segment[]; stats: Record<string, number> | null },
    drop: string[],
    fresh: string[],
  ): { swapped: boolean; indexed: string | null; garbage: string[] } {
    const now = Date.now();
    return this.ctx.storage.transactionSync(() => {
      const cur = this.sql.exec<{ indexed: string }>("SELECT indexed FROM code_index WHERE repo = ?", repo).toArray()[0]?.indexed ?? null;
      const swapped = cur === expected;
      if (swapped)
        this.sql.exec(
          "INSERT OR REPLACE INTO code_index (repo, indexed, segments, updated_at, stats) VALUES (?, ?, ?, ?, ?)",
          repo, next.indexed, JSON.stringify(next.segments), now, next.stats ? JSON.stringify(next.stats) : null,
        );
      for (const k of swapped ? drop : fresh) this.sql.exec("INSERT OR IGNORE INTO garbage (key, at) VALUES (?, ?)", k, now);
      const garbage = this.sql
        .exec<{ key: string }>("SELECT key FROM garbage WHERE at <= ? ORDER BY at LIMIT ?", now - GRACE_MS, DELETE_MAX)
        .toArray()
        .map((r) => r.key);
      for (const k of garbage) this.sql.exec("DELETE FROM garbage WHERE key = ?", k);
      return { swapped, indexed: swapped ? next.indexed : cur, garbage };
    });
  }

  // ---- repositories and commits (src/search/meta.ts) ----

  upsertRepo(row: RepoRow): void {
    upsertRepo(this.sql, row);
  }

  /** Where `repo`'s commit walk stands. */
  commitWalk(repo: string): { indexedTip: string | null; walkTip: string | null; cursor: string | null } {
    const r = this.sql.exec<{ indexed_tip: string | null; walk_tip: string | null; cursor: string | null }>("SELECT * FROM commit_walk WHERE repo = ?", repo).toArray()[0];
    return { indexedTip: r?.indexed_tip ?? null, walkTip: r?.walk_tip ?? null, cursor: r?.cursor ?? null };
  }

  /**
   * One page of the walk from `walkTip`. The walk is done when the page wasn't full (history
   * ended) or added nothing (it reached commits already indexed); then `walkTip` is indexed.
   */
  addCommitPage(repo: string, walkTip: string, commits: EngineCommit[], full: boolean): { done: boolean; cursor: string | null; added: number } {
    return this.ctx.storage.transactionSync(() => {
      const added = addCommits(this.sql, repo, commits);
      const done = !full || added === 0;
      const cursor = done ? null : (commits.at(-1)?.oid ?? null);
      this.sql.exec(
        `INSERT INTO commit_walk (repo, indexed_tip, walk_tip, cursor) VALUES (?, ?, ?, ?)
         ON CONFLICT (repo) DO UPDATE SET indexed_tip = COALESCE(excluded.indexed_tip, indexed_tip), walk_tip = excluded.walk_tip, cursor = excluded.cursor`,
        repo, done ? walkTip : null, done ? null : walkTip, cursor,
      );
      return { done, cursor, added };
    });
  }

  // ---- issues and pull requests (src/search/issues.ts) ----

  /** Where `repo`'s issue feed stands: the Repo DO event seq, and a full pass's next number (null: none). */
  issueWalk(repo: string): { seq: number; number: number | null } {
    const r = this.sql.exec<{ seq: number; number: number | null }>("SELECT seq, number FROM issue_walk WHERE repo = ?", repo).toArray()[0];
    return r ?? { seq: 0, number: 0 };
  }

  /** Store a page of documents and move the cursor, if it is still where the page started (CAS). */
  addIssuePage(repo: string, from: { seq: number; number: number | null }, docs: IssueDoc[], to: { seq: number; number: number | null }): boolean {
    return this.ctx.storage.transactionSync(() => {
      const cur = this.issueWalk(repo);
      if (cur.seq !== from.seq || cur.number !== from.number) return false;
      upsertIssues(this.sql, repo, docs);
      this.sql.exec(
        "INSERT INTO issue_walk (repo, seq, number) VALUES (?, ?, ?) ON CONFLICT (repo) DO UPDATE SET seq = excluded.seq, number = excluded.number",
        repo, to.seq, to.number,
      );
      return true;
    });
  }

  /** Start a full pass over `repo`'s issues (backfill). */
  /**
   * Forget a deleted repository (its `repository` deleted event): a page of at most DROP_PAGE rows
   * from each searchable table, then the small per-repository rows. True while rows remain, so
   * the consumer asks again. Its R2 segments go with the repository's own sweep (r<id>/).
   */
  dropRepo(repo: string): boolean {
    let more = false;
    for (const [table, fts] of [["commits", "commits_fts"], ["issues", "issues_fts"], ["repos", "repos_fts"]] as const) {
      const ids = this.sql.exec<{ id: number }>(`SELECT rowid AS id FROM ${table} WHERE repo = ? LIMIT ?`, repo, DROP_PAGE).toArray().map((r) => r.id);
      if (!ids.length) continue;
      const list = JSON.stringify(ids);
      this.sql.exec(`DELETE FROM ${fts} WHERE rowid IN (SELECT value FROM json_each(?))`, list);
      this.sql.exec(`DELETE FROM ${table} WHERE rowid IN (SELECT value FROM json_each(?))`, list);
      if (ids.length === DROP_PAGE) more = true;
    }
    if (!more) for (const t of ["issue_people", "issue_labels", "issue_walk", "commit_walk", "code_index"]) this.sql.exec(`DELETE FROM ${t} WHERE repo = ?`, repo);
    return more;
  }

  restartIssues(repo: string): void {
    this.sql.exec("INSERT INTO issue_walk (repo, seq, number) VALUES (?, 0, 0) ON CONFLICT (repo) DO UPDATE SET number = 0", repo);
  }

  searchIssues(s: MetaSearch) {
    return searchIssues(this.sql, s);
  }

  searchRepos(s: MetaSearch) {
    return searchRepos(this.sql, s);
  }

  searchCommits(s: MetaSearch) {
    return searchCommits(this.sql, s);
  }
}
