import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env";
import type { FeedEvent, ReviewRow } from "./repo";

export type Role = "reader" | "writer";

export type AccountRef = {
  id: number;
  login: string;
  type: "User" | "Bot" | "Organization";
  owner: string | null;
};
export type Kind = "agent" | "human" | "admin";

export interface Principal {
  name: string;
  kind: Kind;
  /** Administrators: `$ACCEPTANCE_TOKEN`, and humans created with `admin: true`. */
  admin: boolean;
}

export type WriterSpec = string | { name: string; refs?: string[] | null };

/**
 * Singleton (idFromName("registry")): name lookups (accounts and repositories, with numeric
 * ids) and, until the Index DO takes it, the cross-repository index.
 */
export class Registry extends DurableObject<Env> {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    // Name lookups (MODEL.md §1): used on create and in directory listings, never on the git
    // or per-repository API path. Credentials live in Account DOs, access in Repo DOs.
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS accounts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        login_lc TEXT NOT NULL UNIQUE,
        login TEXT NOT NULL,
        type TEXT NOT NULL,
        owner TEXT,
        site_admin INTEGER NOT NULL DEFAULT 0,
        revoked INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS repos (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        full_name_lc TEXT NOT NULL UNIQUE,
        owner TEXT NOT NULL,
        name TEXT NOT NULL,
        handle TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL
      );
      -- The index's copy of direct grants, by repository handle, for filtering cross-repo views
      -- (the Index DO replaces it). Roles in the old names: reader, writer, admin.
      CREATE TABLE IF NOT EXISTS grants (
        repo TEXT NOT NULL,
        agent TEXT NOT NULL,
        role TEXT NOT NULL,
        PRIMARY KEY (repo, agent)
      );
      INSERT OR IGNORE INTO accounts (login_lc, login, type, created_at) VALUES ('acceptance', 'acceptance', 'Organization', 0);
      CREATE VIEW IF NOT EXISTS agents AS
        SELECT login AS name, CASE type WHEN 'Bot' THEN 'agent' ELSE 'human' END AS kind, site_admin AS admin, revoked, created_at
        FROM accounts WHERE type != 'Organization';
    `);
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
    const sc = this.scope(p, "r.handle");
    const role = p.admin ? "'admin'" : "(SELECT role FROM grants g WHERE g.repo = r.handle AND g.agent = ?)";
    return this.sql
      .exec<{ name: string; role: Role | "admin"; created_at: number; head: string | null; refs: number | null; updated_at: number | null; last_push: string | null; open_reviews: number | null }>(
        `SELECT r.handle AS name, ${role} AS role, r.created_at, i.head, i.refs, i.updated_at, i.last_push, i.open_reviews
         FROM repos r LEFT JOIN repo_index i ON i.repo = r.handle
         WHERE r.handle > ? AND ${sc.sql} ORDER BY r.handle LIMIT ?`,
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

  // ---- name lookups ----

  /** Claim a login (case-insensitive); its numeric id, or null if taken. */
  createAccount(a: { login: string; type: "User" | "Bot" | "Organization"; owner?: string | null; siteAdmin?: boolean }): number | null {
    if (this.sql.exec("SELECT 1 FROM accounts WHERE login_lc = ?", a.login.toLowerCase()).toArray().length) return null;
    return this.sql
      .exec<{ id: number }>(
        "INSERT INTO accounts (login_lc, login, type, owner, site_admin, created_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING id",
        a.login.toLowerCase(), a.login, a.type, a.owner ?? null, a.siteAdmin ? 1 : 0, Date.now(),
      )
      .one().id;
  }

  /** Accounts by login (any case), as created; unknown logins are left out. At most 1000. */
  accounts(logins: string[]): AccountRef[] {
    return this.sql
      .exec<AccountRef>(
        "SELECT id, login, type, owner FROM accounts WHERE login_lc IN (SELECT lower(value) FROM json_each(?))",
        JSON.stringify(logins.slice(0, 1000)),
      )
      .toArray();
  }

  /**
   * Claim `owner/name` for a new repository and record its direct grants in the index's copy.
   * Returns its id and the owner's account, or why not.
   */
  createRepo(
    owner: string,
    name: string,
    handle: string,
    grants: { login: string; role: string }[],
  ): { id: number; owner: AccountRef; grantees: AccountRef[] } | { error: "exists" | "no owner" } {
    const [o] = this.accounts([owner]);
    if (!o) return { error: "no owner" };
    const full = `${o.login}/${name}`.toLowerCase();
    if (this.sql.exec("SELECT 1 FROM repos WHERE full_name_lc = ? OR handle = ?", full, handle).toArray().length) return { error: "exists" };
    const id = this.ctx.storage.transactionSync(() => {
      const id = this.sql
        .exec<{ id: number }>(
          "INSERT INTO repos (full_name_lc, owner, name, handle, created_at) VALUES (?, ?, ?, ?, ?) RETURNING id",
          full, o.login, name, handle, Date.now(),
        )
        .one().id;
      for (const g of grants) this.sql.exec("INSERT OR REPLACE INTO grants (repo, agent, role) VALUES (?, ?, ?)", handle, g.login, g.role);
      // Owners see their own repositories in listings (org owners: through the Index DO, later).
      if (o.type !== "Organization") this.sql.exec("INSERT OR REPLACE INTO grants (repo, agent, role) VALUES (?, ?, 'admin')", handle, o.login);
      return id;
    });
    return { id, owner: o, grantees: this.accounts(grants.map((g) => g.login)) };
  }

  /**
   * Release `owner/name` (lowercased): its row and the index's copy of its grants. Returns the
   * handle it went by, or null if there was none. Bounded: two indexed statements.
   */
  deleteRepo(fullLc: string): string | null {
    return this.ctx.storage.transactionSync(() => {
      const r = this.sql.exec<{ handle: string }>("DELETE FROM repos WHERE full_name_lc = ? RETURNING handle", fullLc).toArray()[0];
      if (!r) return null;
      this.sql.exec("DELETE FROM grants WHERE repo = ?", r.handle);
      return r.handle;
    });
  }

  /** Update the index's copy of one direct grant (role null: removed). */
  indexGrant(handle: string, login: string, role: string | null): void {
    if (role) this.sql.exec("INSERT OR REPLACE INTO grants (repo, agent, role) VALUES (?, ?, ?)", handle, login, role);
    else this.sql.exec("DELETE FROM grants WHERE repo = ? AND agent = ?", handle, login);
  }

  /** Mark an account's credentials revoked (or live again) for listings. */
  setRevoked(login: string, revoked: boolean): boolean {
    return this.sql.exec("UPDATE accounts SET revoked = ? WHERE login_lc = ?", revoked ? 1 : 0, login.toLowerCase()).rowsWritten > 0;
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
