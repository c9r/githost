import { DurableObject } from "cloudflare:workers";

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
}
