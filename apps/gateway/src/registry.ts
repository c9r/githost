import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env";
import type { FeedEvent, ReviewRow } from "./repo";

export type Role = "reader" | "writer";
export type Kind = "agent" | "human" | "admin";

export interface Principal {
  name: string;
  kind: Kind;
  /** Administrators: `$ACCEPTANCE_TOKEN`, and humans created with `admin: true`. */
  admin: boolean;
}

export interface Access {
  exists: boolean;
  /** "admin" for administrators (they read and write everything, except protected refs). */
  role: Role | "admin" | null;
  /** Writer scoping: ref patterns this principal may update, or null for any ref. */
  refs: string[] | null;
  protected: string[];
}

export type WriterSpec = string | { name: string; refs?: string[] | null };

const SESSION_MS = 7 * 24 * 3600 * 1000;

/**
 * Singleton (idFromName("registry")): principals (agents and humans) with hashed tokens,
 * sessions, repositories, grants (with ref scoping), protected ref patterns.
 * Tokens are 256-bit random values, so a single SHA-256 is the right hash (no KDF needed).
 */
export class Registry extends DurableObject<Env> {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS agents (
        name TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS repos (
        name TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS grants (
        repo TEXT NOT NULL REFERENCES repos(name),
        agent TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('reader', 'writer')),
        PRIMARY KEY (repo, agent)
      );
      CREATE TABLE IF NOT EXISTS sessions (
        hash TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        expires INTEGER NOT NULL
      );
    `);
    // Columns added after the first schema.
    for (const stmt of [
      "ALTER TABLE agents ADD COLUMN kind TEXT NOT NULL DEFAULT 'agent'",
      "ALTER TABLE agents ADD COLUMN admin INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE grants ADD COLUMN refs TEXT",
      "ALTER TABLE repos ADD COLUMN protected TEXT NOT NULL DEFAULT '[]'",
      "ALTER TABLE agents ADD COLUMN revoked INTEGER NOT NULL DEFAULT 0",
    ]) {
      try {
        this.sql.exec(stmt);
      } catch {
        // already there
      }
    }
    this.sql.exec("CREATE INDEX IF NOT EXISTS agents_token ON agents(token_hash)");
    // The cross-repository index (PLAN.md, "Bounded subrequests"): each Repo DO writes its
    // changes here in the request that made them, so every cross-repo view is one call.
    this.sql.exec(`
      CREATE INDEX IF NOT EXISTS grants_agent ON grants(agent, repo);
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
      CREATE TABLE IF NOT EXISTS repo_index (
        repo TEXT PRIMARY KEY,
        head TEXT,
        refs INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER,
        last_push TEXT,
        open_reviews INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS review_index (
        repo TEXT NOT NULL,
        id INTEGER NOT NULL,
        state TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        data TEXT NOT NULL,
        PRIMARY KEY (repo, id)
      );
      CREATE INDEX IF NOT EXISTS review_index_state ON review_index(state, updated_at);
    `);
  }

  // ---- the cross-repository index ----

  /** Repositories `p` reads, as SQL over `repo` (admins: all). */
  private scope(p: Principal, col = "repo"): { sql: string; args: string[] } {
    return p.admin ? { sql: "1", args: [] } : { sql: `${col} IN (SELECT repo FROM grants WHERE agent = ?)`, args: [p.name] };
  }

  /** One Repo DO's changes: new events (idempotent by repoSeq), its summary, changed reviews. */
  index(repo: string, u: { events: FeedEvent[]; summary: RepoSummaryRow; reviews: IndexedReview[] }): void {
    let added = 0;
    this.ctx.storage.transactionSync(() => {
      for (const e of u.events)
        added += this.sql.exec(
          "INSERT OR IGNORE INTO events (repo, repo_seq, type, agent, kind, at, data) VALUES (?, ?, ?, ?, ?, ?, ?)",
          repo, e.repoSeq, e.type, e.agent, e.kind, e.at, JSON.stringify(e.data),
        ).rowsWritten;
      const s = u.summary;
      this.sql.exec(
        "INSERT OR REPLACE INTO repo_index (repo, head, refs, updated_at, last_push, open_reviews) VALUES (?, ?, ?, ?, ?, ?)",
        repo, s.head, s.refs, s.updatedAt, s.lastPush ? JSON.stringify(s.lastPush) : null, s.openReviews,
      );
      for (const r of u.reviews)
        this.sql.exec(
          "INSERT OR REPLACE INTO review_index (repo, id, state, updated_at, data) VALUES (?, ?, ?, ?, ?)",
          repo, r.id, r.state, r.updatedAt, JSON.stringify(r),
        );
    });
    if (added) {
      const w = [...this.waiters];
      this.waiters.clear();
      for (const f of w) f();
    }
  }

  /** `GET /api/repos`: one page of visible repositories with their summaries, by name. */
  repoPage(p: Principal, after: string, limit: number): RepoListItem[] {
    const sc = this.scope(p, "r.name");
    const role = p.admin ? "'admin'" : "(SELECT role FROM grants g WHERE g.repo = r.name AND g.agent = ?)";
    return this.sql
      .exec<{ name: string; role: Role | "admin"; created_at: number; head: string | null; refs: number | null; updated_at: number | null; last_push: string | null; open_reviews: number | null }>(
        `SELECT r.name, ${role} AS role, r.created_at, i.head, i.refs, i.updated_at, i.last_push, i.open_reviews
         FROM repos r LEFT JOIN repo_index i ON i.repo = r.name
         WHERE r.name > ? AND ${sc.sql} ORDER BY r.name LIMIT ?`,
        ...(p.admin ? [] : [p.name]), after, ...sc.args, limit,
      )
      .toArray()
      .map((r) => ({
        name: r.name,
        role: r.role,
        createdAt: r.created_at,
        defaultBranch: r.head,
        refs: r.refs ?? 0,
        openReviews: r.open_reviews ?? 0,
        updatedAt: r.updated_at,
        lastPush: r.last_push ? (JSON.parse(r.last_push) as RepoSummaryRow["lastPush"]) : null,
      }));
  }

  /**
   * `GET /api/reviews`: one page of reviews in visible repositories. `order` "recent" is newest
   * update first, "waiting" oldest first. The cursor is opaque: `<updatedAt>:<id>:<repo>`.
   */
  reviewPage(p: Principal, q: { states: string[] | null; repo: string | null; order: "recent" | "waiting"; after: string | null; limit: number }) {
    const sc = this.scope(p);
    const where = [sc.sql];
    const args: (string | number)[] = [...sc.args];
    if (q.states) {
      where.push("state IN (SELECT value FROM json_each(?))");
      args.push(JSON.stringify(q.states));
    }
    if (q.repo) {
      where.push("repo = ?");
      args.push(q.repo);
    }
    const op = q.order === "waiting" ? ">" : "<";
    if (q.after) {
      const m = /^(\d+):(\d+):(.*)$/.exec(q.after);
      if (m) {
        where.push(`(updated_at, id, repo) ${op} (?, ?, ?)`);
        args.push(Number(m[1]), Number(m[2]), m[3]);
      }
    }
    const dir = q.order === "waiting" ? "ASC" : "DESC";
    const role = p.admin ? "'admin'" : "(SELECT role FROM grants g WHERE g.repo = review_index.repo AND g.agent = ?)";
    const rows = this.sql
      .exec<{ repo: string; id: number; updated_at: number; data: string; role: string }>(
        `SELECT repo, id, updated_at, data, ${role} AS role FROM review_index WHERE ${where.join(" AND ")}
         ORDER BY updated_at ${dir}, id ${dir}, repo ${dir} LIMIT ?`,
        ...(p.admin ? [] : [p.name]), ...args, q.limit + 1,
      )
      .toArray();
    const more = rows.length > q.limit;
    const page = rows.slice(0, q.limit);
    const last = page[page.length - 1];
    return {
      reviews: page.map((r) => ({ ...(JSON.parse(r.data) as IndexedReview), source: `refs/reviews/${r.id}`, repo: r.repo, role: r.role })),
      cursor: more && last ? `${last.updated_at}:${last.id}:${last.repo}` : null,
    };
  }

  private waiters = new Set<() => void>();

  private eventQuery(p: Principal, q: EventQuery): { events: OutEvent[]; cursor: string } {
    const sc = this.scope(p);
    const where = ["seq > ?", sc.sql];
    const args: (string | number)[] = [q.after, ...sc.args];
    if (q.repo) {
      where.push("repo = ?");
      args.push(q.repo);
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
      .exec<EventRow>(
        `SELECT seq, repo, type, agent, kind, at, data FROM events WHERE ${where.join(" AND ")} ORDER BY seq ${q.last ? "DESC" : ""} LIMIT ?`,
        ...args,
      )
      .toArray();
    if (q.last) rows.reverse();
    // With `last`, or no match, the cursor is the head: everything up to it has been
    // considered, so filtered readers never rescan.
    const cursor = !q.last && rows.length ? rows[rows.length - 1].seq : Math.max(q.after, this.latestSeq());
    return { events: rows.map(outEvent), cursor: String(cursor) };
  }

  private latestSeq(): number {
    return this.sql.exec<{ s: number | null }>("SELECT MAX(seq) AS s FROM events").one().s ?? 0;
  }

  /** The event feed, filtered to repositories `p` reads. Long-polls here, inside the DO. */
  async events(p: Principal, q: EventQuery): Promise<{ events: OutEvent[]; cursor: string }> {
    const deadline = Date.now() + Math.min(q.wait ?? 0, 30) * 1000;
    for (;;) {
      const res = this.eventQuery(p, q);
      if (q.last) return res;
      const remaining = deadline - Date.now();
      if (res.events.length || remaining <= 0) return res;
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

  /** False if the name is taken. */
  createAgent(name: string, tokenHash: string): boolean {
    return this.createPrincipal(name, tokenHash, "agent", false);
  }

  createPrincipal(name: string, tokenHash: string, kind: "agent" | "human", admin: boolean): boolean {
    if (name === "admin" || this.sql.exec("SELECT 1 FROM agents WHERE name = ?", name).toArray().length) return false;
    this.sql.exec(
      "INSERT INTO agents (name, token_hash, created_at, kind, admin) VALUES (?, ?, ?, ?, ?)",
      name,
      tokenHash,
      Date.now(),
      kind,
      admin ? 1 : 0,
    );
    return true;
  }

  private principalRow(where: string, v: string): Principal | null {
    const r = this.sql
      .exec<{ name: string; kind: "agent" | "human"; admin: number }>(`SELECT name, kind, admin FROM agents WHERE ${where} = ?`, v)
      .toArray()[0];
    return r ? { name: r.name, kind: r.kind, admin: !!r.admin } : null;
  }

  /** A bearer token: an agent's or human's own token, or a session. */
  byToken(tokenHash: string): Principal | null {
    const p = this.principalRow("token_hash", tokenHash);
    if (p) return p;
    const s = this.sql.exec<{ name: string; expires: number }>("SELECT name, expires FROM sessions WHERE hash = ?", tokenHash).toArray()[0];
    if (!s || s.expires < Date.now()) return null;
    return this.principalRow("name", s.name);
  }

  byNameAndToken(name: string, tokenHash: string): Principal | null {
    const row = this.sql.exec<{ token_hash: string }>("SELECT token_hash FROM agents WHERE name = ?", name).toArray()[0];
    if (!row || !timingSafeEqualHex(row.token_hash, tokenHash)) return null;
    return this.principalRow("name", name);
  }

  createSession(sessionHash: string, name: string): number {
    const expires = Date.now() + SESSION_MS;
    this.sql.exec("DELETE FROM sessions WHERE expires < ?", Date.now());
    this.sql.exec("INSERT INTO sessions VALUES (?, ?, ?)", sessionHash, name, expires);
    return expires;
  }

  deleteSession(sessionHash: string): void {
    this.sql.exec("DELETE FROM sessions WHERE hash = ?", sessionHash);
  }

  /** Replace a principal's token (rotation; also lifts a revocation) and end its sessions. */
  setToken(name: string, tokenHash: string): boolean {
    const n = this.sql.exec("UPDATE agents SET token_hash = ?, revoked = 0 WHERE name = ?", tokenHash, name).rowsWritten;
    this.sql.exec("DELETE FROM sessions WHERE name = ?", name);
    return n > 0;
  }

  /** Revoke: no token matches any more, sessions end. The name, grants and history stay. */
  revoke(name: string): boolean {
    const n = this.sql.exec("UPDATE agents SET token_hash = 'revoked', revoked = 1 WHERE name = ?", name).rowsWritten;
    this.sql.exec("DELETE FROM sessions WHERE name = ?", name);
    return n > 0;
  }

  /** False if the name is taken. A name in both lists is a writer. */
  createRepo(name: string, writers: WriterSpec[], readers: string[], protectedRefs: string[] = []): boolean {
    if (this.sql.exec("SELECT 1 FROM repos WHERE name = ?", name).toArray().length) return false;
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("INSERT INTO repos (name, created_at, protected) VALUES (?, ?, ?)", name, Date.now(), JSON.stringify(protectedRefs));
      for (const r of readers) this.sql.exec("INSERT OR REPLACE INTO grants (repo, agent, role, refs) VALUES (?, ?, 'reader', NULL)", name, r);
      for (const w of writers) {
        const n = typeof w === "string" ? w : w.name;
        const refs = typeof w === "string" || !w.refs ? null : JSON.stringify(w.refs);
        this.sql.exec("INSERT OR REPLACE INTO grants (repo, agent, role, refs) VALUES (?, ?, 'writer', ?)", name, n, refs);
      }
    });
    return true;
  }

  repoExists(name: string): boolean {
    return this.sql.exec("SELECT 1 FROM repos WHERE name = ?", name).toArray().length > 0;
  }

  access(repo: string, p: Principal): Access {
    const r = this.sql.exec<{ protected: string }>("SELECT protected FROM repos WHERE name = ?", repo).toArray()[0];
    if (!r) return { exists: false, role: null, refs: null, protected: [] };
    const prot = JSON.parse(r.protected) as string[];
    if (p.admin) return { exists: true, role: "admin", refs: null, protected: prot };
    const g = this.sql
      .exec<{ role: Role; refs: string | null }>("SELECT role, refs FROM grants WHERE repo = ? AND agent = ?", repo, p.name)
      .toArray()[0];
    return { exists: true, role: g?.role ?? null, refs: g?.refs ? (JSON.parse(g.refs) as string[]) : null, protected: prot };
  }

  /** Authenticate an agent (Basic credentials) and find its access to a repository. */
  authorize(
    repo: string,
    agent: string,
    tokenHash: string,
  ): { authenticated: boolean; repoExists: boolean; role: Role | null; principal: Principal | null; access: Access | null } {
    const principal = this.byNameAndToken(agent, tokenHash);
    const repoExists = this.repoExists(repo);
    if (!principal || !repoExists) return { authenticated: !!principal, repoExists, role: null, principal, access: null };
    const access = this.access(repo, principal);
    const role = access.role === "admin" ? "writer" : access.role;
    return { authenticated: true, repoExists, role, principal, access };
  }

  /**
   * The credential's principal and its grant on `repo`, in one call (auth/authorize.ts).
   * `cred`: a Basic login and token hash, a bearer/session token hash, or null (anonymous).
   */
  authContext(
    repo: string,
    cred: { login: string | null; hash: string } | null,
  ): { principal: Principal | null; exists: boolean; grant: { role: Role; refs: string[] | null } | null; protected: string[] } {
    const principal = !cred ? null : cred.login !== null ? this.byNameAndToken(cred.login, cred.hash) : this.byToken(cred.hash);
    const r = this.sql.exec<{ protected: string }>("SELECT protected FROM repos WHERE name = ?", repo).toArray()[0];
    if (!r) return { principal, exists: false, grant: null, protected: [] };
    const g = principal
      ? this.sql.exec<{ role: Role; refs: string | null }>("SELECT role, refs FROM grants WHERE repo = ? AND agent = ?", repo, principal.name).toArray()[0]
      : undefined;
    return {
      principal,
      exists: true,
      grant: g ? { role: g.role, refs: g.refs ? (JSON.parse(g.refs) as string[]) : null } : null,
      protected: JSON.parse(r.protected) as string[],
    };
  }

  repoInfo(repo: string): {
    createdAt: number;
    protected: string[];
    grants: { name: string; kind: string; role: Role; refs: string[] | null }[];
  } | null {
    const r = this.sql.exec<{ created_at: number; protected: string }>("SELECT created_at, protected FROM repos WHERE name = ?", repo).toArray()[0];
    if (!r) return null;
    const grants = this.sql
      .exec<{ name: string; kind: string | null; role: Role; refs: string | null }>(
        "SELECT g.agent AS name, a.kind, g.role, g.refs FROM grants g LEFT JOIN agents a ON a.name = g.agent WHERE g.repo = ? ORDER BY g.agent",
        repo,
      )
      .toArray()
      .map((g) => ({ name: g.name, kind: g.kind ?? "agent", role: g.role, refs: g.refs ? (JSON.parse(g.refs) as string[]) : null }));
    return { createdAt: r.created_at, protected: JSON.parse(r.protected) as string[], grants };
  }

  setGrant(repo: string, name: string, role: Role, refs: string[] | null): boolean {
    if (!this.repoExists(repo)) return false;
    this.sql.exec("INSERT OR REPLACE INTO grants (repo, agent, role, refs) VALUES (?, ?, ?, ?)", repo, name, role, refs ? JSON.stringify(refs) : null);
    return true;
  }

  deleteGrant(repo: string, name: string): void {
    this.sql.exec("DELETE FROM grants WHERE repo = ? AND agent = ?", repo, name);
  }

  setProtected(repo: string, patterns: string[]): boolean {
    if (!this.repoExists(repo)) return false;
    this.sql.exec("UPDATE repos SET protected = ? WHERE name = ?", JSON.stringify(patterns), repo);
    return true;
  }

  /**
   * Principals sharing a readable repository with `p` (all, for admins), with those repos, by
   * name, one page at a time. Administrators act everywhere, so everyone sees them.
   */
  principals(p: Principal, after = "", limit = 500, only: string | null = null): PrincipalItem[] {
    const sc = this.scope(p, "g.repo");
    const visible = p.admin
      ? "1"
      : "(a.admin = 1 OR a.name = ? OR EXISTS (SELECT 1 FROM grants g WHERE g.agent = a.name AND g.repo IN (SELECT repo FROM grants WHERE agent = ?)))";
    const rows = this.sql
      .exec<{ name: string; kind: string; created_at: number; admin: number; revoked: number; repos: string }>(
        `SELECT a.name, a.kind, a.created_at, a.admin, a.revoked,
           (SELECT json_group_array(json_object('name', g.repo, 'role', g.role)) FROM (SELECT * FROM grants g WHERE g.agent = a.name AND ${sc.sql} ORDER BY g.repo) g) AS repos
         FROM agents a WHERE a.name > ? ${only === null ? "" : "AND a.name = ?"} AND ${visible} ORDER BY a.name LIMIT ?`,
        ...sc.args, after, ...(only === null ? [] : [only]), ...(p.admin ? [] : [p.name, p.name]), limit,
      )
      .toArray();
    return rows.map((a) => ({
      name: a.name,
      kind: a.kind,
      admin: !!a.admin,
      revoked: !!a.revoked,
      createdAt: a.created_at,
      repos: JSON.parse(a.repos) as { name: string; role: Role }[],
    }));
  }
}

export interface RepoSummaryRow {
  head: string | null;
  refs: number;
  updatedAt: number | null;
  lastPush: { agent: string; ref: string; at: number } | null;
  openReviews: number;
}

export type RepoListItem = Omit<RepoSummaryRow, "head" | "lastPush"> & {
  name: string;
  role: Role | "admin";
  createdAt: number;
  defaultBranch: string | null;
  lastPush: RepoSummaryRow["lastPush"];
};

/** A review as the index holds it: the row, the latest verdict per reviewer on the current
 * revision, and the last known mergeability and size (null until something computed them). */
export type IndexedReview = ReviewRow & {
  verdicts: { by: string; byKind: string; verdict: "approve" | "reject"; revision: number; at: number }[];
  commentCount: number;
  mergeable: string;
  conflicts: string[] | null;
  size: { files: number; additions: number; deletions: number } | null;
};

export interface PrincipalItem {
  name: string;
  kind: string;
  admin: boolean;
  revoked: boolean;
  createdAt: number;
  repos: { name: string; role: Role }[];
}

export interface EventQuery {
  after: number;
  limit: number;
  repo?: string | null;
  agent?: string | null;
  types?: string[] | null;
  /** The newest `last` matching events (oldest first) instead of paging from `after`. */
  last?: number | null;
  /** Long-poll: seconds to hold the request if nothing matches yet. */
  wait?: number;
}

type EventRow = { seq: number; repo: string; type: string; agent: string; kind: string; at: number; data: string };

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

function outEvent(r: EventRow): OutEvent {
  return { ...(JSON.parse(r.data) as Record<string, unknown>), id: r.seq, cursor: String(r.seq), at: r.at, repo: r.repo, agent: r.agent, kind: r.kind, type: r.type };
}

function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
