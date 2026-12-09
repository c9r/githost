import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env";
import type { FeedEvent } from "./repo";

export interface FeedQuery {
  after: number;
  limit: number;
  /** Repositories to include; null for all (administrators). */
  repos: string[] | null;
  agent?: string | null;
  types?: string[] | null;
  /** Return the newest `last` matching events (oldest first) instead of paging from `after`. */
  last?: number | null;
  /** Long-poll: seconds to hold the request if nothing matches yet. */
  wait?: number;
}

export interface OutEvent {
  id: number;
  cursor: string;
  at: number;
  repo: string;
  agent: string;
  kind: string;
  type: string;
  [k: string]: unknown;
}

/**
 * Singleton (idFromName("feed")): every repository's events, merged in the order they reached
 * the Feed, with one global sequence that serves as the cursor. Repos forward their own
 * append-only logs here (see Repo.flush); (repo, repoSeq) makes forwarding idempotent.
 */
export class Feed extends DurableObject<Env> {
  private sql: SqlStorage;
  private waiters = new Set<() => void>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        repo TEXT NOT NULL,
        repo_seq INTEGER NOT NULL,
        type TEXT NOT NULL,
        agent TEXT NOT NULL,
        kind TEXT NOT NULL,
        at INTEGER NOT NULL,
        data TEXT NOT NULL,
        UNIQUE (repo, repo_seq)
      );
      CREATE INDEX IF NOT EXISTS events_repo ON events(repo, seq);
      CREATE INDEX IF NOT EXISTS events_agent ON events(agent, seq);
    `);
  }

  append(repo: string, events: FeedEvent[]): void {
    let added = 0;
    this.ctx.storage.transactionSync(() => {
      for (const e of events) {
        added += this.sql.exec(
          "INSERT OR IGNORE INTO events (repo, repo_seq, type, agent, kind, at, data) VALUES (?, ?, ?, ?, ?, ?, ?)",
          repo,
          e.repoSeq,
          e.type,
          e.agent,
          e.kind,
          e.at,
          JSON.stringify(e.data),
        ).rowsWritten;
      }
    });
    if (added) {
      const w = [...this.waiters];
      this.waiters.clear();
      for (const f of w) f();
    }
  }

  private query(q: FeedQuery): { events: OutEvent[]; cursor: string } {
    const where = ["seq > ?"];
    const args: (string | number)[] = [q.after];
    if (q.repos) {
      where.push("repo IN (SELECT value FROM json_each(?))");
      args.push(JSON.stringify(q.repos));
    }
    if (q.agent) {
      where.push("agent = ?");
      args.push(q.agent);
    }
    if (q.types?.length) {
      where.push("type IN (SELECT value FROM json_each(?))");
      args.push(JSON.stringify(q.types));
    }
    args.push(q.last ?? q.limit);
    const rows = this.sql
      .exec<{ seq: number; repo: string; type: string; agent: string; kind: string; at: number; data: string }>(
        `SELECT seq, repo, type, agent, kind, at, data FROM events WHERE ${where.join(" AND ")} ORDER BY seq ${q.last ? "DESC" : ""} LIMIT ?`,
        ...args,
      )
      .toArray();
    if (q.last) {
      rows.reverse();
      // The head: everything up to now has been considered.
      return { events: rows.map((r) => this.out(r)), cursor: String(Math.max(q.after, this.latest())) };
    }
    const events = rows.map((r) => this.out(r));
    // With no match, still advance the cursor past what was scanned, so filtered readers
    // don't rescan: the latest sequence is a safe cursor (anything after it is new).
    const last = rows.length ? rows[rows.length - 1].seq : Math.max(q.after, this.latest());
    return { events, cursor: String(last) };
  }

  private out(r: { seq: number; repo: string; type: string; agent: string; kind: string; at: number; data: string }): OutEvent {
    return {
      ...(JSON.parse(r.data) as Record<string, unknown>),
      id: r.seq,
      cursor: String(r.seq),
      at: r.at,
      repo: r.repo,
      agent: r.agent,
      kind: r.kind,
      type: r.type,
    };
  }

  private latest(): number {
    return this.sql.exec<{ s: number | null }>("SELECT MAX(seq) AS s FROM events").one().s ?? 0;
  }

  async read(q: FeedQuery): Promise<{ events: OutEvent[]; cursor: string }> {
    const deadline = Date.now() + Math.min(q.wait ?? 0, 30) * 1000;
    for (;;) {
      const res = this.query(q);
      if (q.last) return res;
      const remaining = deadline - Date.now();
      if (res.events.length || remaining <= 0) return res;
      // Only wait for events newer than what we've scanned.
      q = { ...q, after: Number(res.cursor) };
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(t);
          this.waiters.delete(done);
          resolve();
        };
        const t = setTimeout(done, remaining);
        this.waiters.add(done);
      });
    }
  }
}
