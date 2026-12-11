import { DurableObject } from "cloudflare:workers";
import { applyAspectMigrations, baseline, type Migration } from "./migrate";
import type { Env } from "./env";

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
 * The registry schema from before versions began (githost d3498681), frozen: version 1 of
 * REGISTRY_MIGRATIONS (src/migrate.ts). A change is a new entry at the end of the list.
 */
function registryBaseline(sql: SqlStorage): void {
  // Name lookups (MODEL.md §1): used on create and in directory listings, never on the git
  // or per-repository API path. Credentials live in Account DOs, access in Repo DOs.
  sql.exec(`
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
  sql.exec("CREATE INDEX IF NOT EXISTS grants_agent ON grants(agent, repo)");
  sql.exec("CREATE TABLE IF NOT EXISTS grant_seq (repo TEXT NOT NULL, agent TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY (repo, agent))");
  // The cross-repository index (feed, repo summaries, reviews) moved to the Index DO
  // (src/events/index-do.ts), fed by the `index` queue; drop what is left of it here.
  sql.exec("DROP TABLE IF EXISTS events; DROP TABLE IF EXISTS repo_index; DROP TABLE IF EXISTS review_index;");
}

/** This class's schema migrations, in the order they apply. Append only (docs/UPGRADING.md). */
export const REGISTRY_MIGRATIONS: readonly Migration[] = [baseline("registry", (s) => registryBaseline(s.sql))];

/**
 * Singleton (idFromName("registry")): name lookups (accounts and repositories, with numeric
 * ids) and, until the Index DO takes it, the cross-repository index.
 */
export class Registry extends DurableObject<Env> {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    applyAspectMigrations(ctx.storage, REGISTRY_MIGRATIONS);
  }

  /** Repositories `p` reads, as SQL over `repo` (admins: all). */
  private scope(p: Principal, col = "repo"): { sql: string; args: string[] } {
    return p.admin ? { sql: "1", args: [] } : { sql: `${col} IN (SELECT repo FROM grants WHERE agent = ?)`, args: [p.name] };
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

  /** createAccount, with the owner's id (provenance's on_behalf_of) read in the same call. */
  createAccountWithOwner(a: { login: string; type: "User" | "Bot" | "Organization"; owner?: string | null; siteAdmin?: boolean }): { id: number; ownerId: number | null } | null {
    const id = this.createAccount(a);
    if (id === null) return null;
    const ownerId = a.owner ? (this.accounts([a.owner])[0]?.id ?? null) : null;
    return { id, ownerId };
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
   * The index consumer's grant changes (from `repository` and `member` events), in one call off
   * the request path. `seq` is the Repo DO's event seq: a late change never undoes a newer one.
   */
  indexGrants(changes: { repo: string; login: string; role: string | null; seq: number }[]): void {
    this.ctx.storage.transactionSync(() => {
      for (const c of changes) {
        const last = this.sql.exec<{ seq: number }>("SELECT seq FROM grant_seq WHERE repo = ? AND agent = ?", c.repo, c.login).toArray()[0]?.seq ?? -1;
        if (c.seq <= last) continue;
        this.sql.exec("INSERT OR REPLACE INTO grant_seq (repo, agent, seq) VALUES (?, ?, ?)", c.repo, c.login, c.seq);
        if (c.role) this.sql.exec("INSERT OR REPLACE INTO grants (repo, agent, role) VALUES (?, ?, ?)", c.repo, c.login, c.role);
        else this.sql.exec("DELETE FROM grants WHERE repo = ? AND agent = ?", c.repo, c.login);
      }
    });
  }

  /**
   * Release `owner/name` (lowercased): its row and the index's copy of its grants (with their seqs: a
   * recreated repository's Repo DO counts from 1 again). Returns the
   * handle it went by, or null if there was none. Bounded: three indexed statements.
   */
  deleteRepo(fullLc: string): string | null {
    return this.ctx.storage.transactionSync(() => {
      const r = this.sql.exec<{ handle: string }>("DELETE FROM repos WHERE full_name_lc = ? RETURNING handle", fullLc).toArray()[0];
      if (!r) return null;
      this.sql.exec("DELETE FROM grants WHERE repo = ?", r.handle);
      this.sql.exec("DELETE FROM grant_seq WHERE repo = ?", r.handle);
      return r.handle;
    });
  }

  /**
   * Every account (people, agents, organizations), by login, a page at a time: an instance's
   * accounts export (docs/BACKUP.md). Names and flags only; credentials live in Account DOs.
   */
  accountPage(after = "", limit = 500): AccountItem[] {
    return this.sql
      .exec<{ name: string; id: number; type: AccountRef["type"]; owner: string | null; site_admin: number; revoked: number; created_at: number }>(
        "SELECT login AS name, id, type, owner, site_admin, revoked, created_at FROM accounts WHERE login_lc > lower(?) ORDER BY login_lc LIMIT ?",
        after, limit,
      )
      .toArray()
      .map((a) => ({ name: a.name, id: a.id, type: a.type, owner: a.owner, siteAdmin: !!a.site_admin, revoked: !!a.revoked, createdAt: a.created_at }));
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

export interface AccountItem {
  name: string;
  id: number;
  type: AccountRef["type"];
  owner: string | null;
  siteAdmin: boolean;
  revoked: boolean;
  createdAt: number;
}

export interface PrincipalItem {
  name: string;
  kind: string;
  admin: boolean;
  revoked: boolean;
  createdAt: number;
  repos: { name: string; role: Role }[];
}
