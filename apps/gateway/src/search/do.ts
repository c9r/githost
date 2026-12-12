import { DurableObject } from "cloudflare:workers";
import { applyAspectMigrations, baseline, type Migration } from "../migrate";
import { type IssueDoc, ISSUE_SCHEMA, searchIssues, upsertIssues } from "./issues";
import { addCommits, type EngineCommit, META_SCHEMA, type RepoRow, type Search as MetaSearch, searchCommits, searchRepos, upsertRepo } from "./meta";

/** One index segment, as the engine reports it. `key` is the full R2 key, `search/<repo>/<name>.seg`. */
export interface Segment {
  key: string;
  docs: number;
  bytes: number;
}

/** A repository's commit walk (Search.commitWalk). */
export interface CommitWalk {
  indexedTip: string | null;
  walkTip: string | null;
  frontier: string[];
  /** The earlier walker's row: reset before walking (Search.resetCommitWalk). */
  legacy?: boolean;
}

/** The commit walk row's version (#102: frontier walks). */
const WALK_V = 2;
/** Commits one resetCommitWalk() step deletes. */
const RESET_PAGE = 5000;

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

/**
 * The search schema from before versions began (githost 1e8d7149), frozen: version 1 of
 * SEARCH_MIGRATIONS (src/migrate.ts). A change is a new entry at the end of the list.
 */
function searchBaseline(sql: SqlStorage): void {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS code_index (
      repo TEXT PRIMARY KEY, indexed TEXT NOT NULL, segments TEXT NOT NULL,
      updated_at INTEGER NOT NULL, stats TEXT
    );
    CREATE TABLE IF NOT EXISTS garbage (key TEXT PRIMARY KEY, at INTEGER NOT NULL);
  `);
  sql.exec(META_SCHEMA);
  // #102: walks by this code mark their row v = 2; a row without it is the earlier walker's.
  if (!sql.exec<{ name: string }>("PRAGMA table_info(commit_walk)").toArray().some((c) => c.name === "v"))
    sql.exec("ALTER TABLE commit_walk ADD COLUMN v INTEGER");
  sql.exec(ISSUE_SCHEMA);
}

/** This class's schema migrations, in the order they apply. Append only (docs/UPGRADING.md). */
export const SEARCH_MIGRATIONS: readonly Migration[] = [baseline("search", (s) => searchBaseline(s.sql))];

export class Search extends DurableObject {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env as never);
    this.sql = ctx.storage.sql;
    applyAspectMigrations(ctx.storage, SEARCH_MIGRATIONS);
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

  /**
   * The search consumer's one call here per index run while search moves into the Repo DO: the
   * repository's row for repository search, and its old code manifest (to adopt as the base of
   * its first index in the Repo DO). Goes with the class (projects/platform/notebooks/search.md).
   */
  upsertRepoAndManifest(row: RepoRow): Manifest | null {
    upsertRepo(this.sql, row);
    return this.manifest(row.repo);
  }

  /**
   * Where `repo`'s commit walk stands: the tip whose history is fully indexed, and the walk in
   * progress, if any (`walkTip` and its frontier). `legacy`: the row is the earlier walker's
   * (no v = 2), whose index may hold the top of a history without the rest (it paged down from
   * the tip and could stop early), so the next steps reset it (resetCommitWalk).
   */
  commitWalk(repo: string): CommitWalk {
    const r = this.sql.exec<{ indexed_tip: string | null; walk_tip: string | null; cursor: string | null; v: number | null }>("SELECT * FROM commit_walk WHERE repo = ?", repo).toArray()[0];
    if (r && r.v !== WALK_V) return { indexedTip: null, walkTip: null, frontier: [], legacy: true };
    let frontier: unknown = null;
    try {
      frontier = r?.cursor ? JSON.parse(r.cursor) : null;
    } catch {}
    const ok = r?.walk_tip && Array.isArray(frontier) && frontier.length > 0;
    return { indexedTip: r?.indexed_tip ?? null, walkTip: ok ? r.walk_tip : null, frontier: ok ? (frontier as string[]) : [] };
  }

  /**
   * One step of resetting an earlier walker's index of `repo`: delete up to RESET_PAGE of its
   * commits; once none are left, a fresh walk row (v = 2), so the next walk starts at the tip.
   */
  resetCommitWalk(repo: string): CommitWalk {
    return this.ctx.storage.transactionSync(() => {
      if (!this.commitWalk(repo).legacy) return this.commitWalk(repo);
      const ids = JSON.stringify(this.sql.exec<{ id: number }>("SELECT rowid AS id FROM commits WHERE repo = ? LIMIT ?", repo, RESET_PAGE).toArray().map((r) => r.id));
      this.sql.exec("DELETE FROM commits_fts WHERE rowid IN (SELECT value FROM json_each(?))", ids);
      const n = this.sql.exec("DELETE FROM commits WHERE rowid IN (SELECT value FROM json_each(?))", ids).rowsWritten;
      if (n < RESET_PAGE) this.sql.exec("UPDATE commit_walk SET indexed_tip = NULL, walk_tip = NULL, cursor = NULL, v = ? WHERE repo = ?", WALK_V, repo);
      return this.commitWalk(repo);
    });
  }

  /**
   * One step of the walk toward `walkTip`, which read `commits` (at most a page) from the engine
   * starting at `frontier`. Compare-and-swap: the step applies only if the walk is still at
   * `frontier` (or, for `frontier = [walkTip]`, if no walk is in progress), so a duplicate
   * consumer's step is refused (`ok: false`).
   *
   * The indexed commits are closed under ancestry once a walk is done, so every unindexed commit
   * reachable from the tip is reachable through unindexed commits. The next frontier is the old
   * one plus the parents of the commits this page added, minus everything now indexed: an
   * already-indexed commit's parents are indexed too, and need no walk. The walk is done when the
   * frontier is empty; each step costs one page however deep the history is.
   */
  addCommitPage(repo: string, walkTip: string, frontier: string[], commits: EngineCommit[]): { ok: boolean; added: number; walk: CommitWalk } {
    return this.ctx.storage.transactionSync(() => {
      const cur = this.commitWalk(repo);
      const same = cur.walkTip === walkTip && cur.frontier.length === frontier.length && cur.frontier.every((o, i) => o === frontier[i]);
      const fresh = cur.walkTip === null && !cur.legacy && frontier.length === 1 && frontier[0] === walkTip;
      if (!same && !fresh) return { ok: false, added: 0, walk: cur };
      const added = addCommits(this.sql, repo, commits);
      const candidates = [...new Set([...frontier, ...added.flatMap((c) => c.parents)])];
      const indexed = new Set(
        this.sql
          .exec<{ sha: string }>("SELECT sha FROM commits WHERE repo = ? AND sha IN (SELECT value FROM json_each(?))", repo, JSON.stringify(candidates))
          .toArray()
          .map((r) => r.sha),
      );
      const next = candidates.filter((o) => !indexed.has(o));
      const done = next.length === 0;
      this.sql.exec(
        `INSERT INTO commit_walk (repo, indexed_tip, walk_tip, cursor, v) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (repo) DO UPDATE SET indexed_tip = COALESCE(excluded.indexed_tip, indexed_tip), walk_tip = excluded.walk_tip, cursor = excluded.cursor, v = excluded.v`,
        repo, done ? walkTip : null, done ? null : walkTip, done ? null : JSON.stringify(next), WALK_V,
      );
      return { ok: true, added: added.length, walk: this.commitWalk(repo) };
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
