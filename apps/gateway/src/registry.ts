import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env";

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
    this.sql.exec("CREATE INDEX IF NOT EXISTS grants_agent ON grants(agent, repo)");
    // The cross-repository index moved to the Index DO (src/events/index-do.ts), fed by queues.
  }

  /** Repositories `p` reads, as SQL over `col` (admins: all). */
  private scope(p: Principal, col = "repo"): { sql: string; args: string[] } {
    return p.admin ? { sql: "1", args: [] } : { sql: `${col} IN (SELECT repo FROM grants WHERE agent = ?)`, args: [p.name] };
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

export interface PrincipalItem {
  name: string;
  kind: string;
  admin: boolean;
  revoked: boolean;
  createdAt: number;
  repos: { name: string; role: Role }[];
}

function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
