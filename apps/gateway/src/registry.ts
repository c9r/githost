import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env";

export type Role = "reader" | "writer";

/**
 * Singleton (idFromName("registry")): agents with hashed tokens, repositories, grants.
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
    `);
  }

  /** False if the name is taken. */
  createAgent(name: string, tokenHash: string): boolean {
    if (this.sql.exec("SELECT 1 FROM agents WHERE name = ?", name).toArray().length) return false;
    this.sql.exec("INSERT INTO agents VALUES (?, ?, ?)", name, tokenHash, Date.now());
    return true;
  }

  /** False if the name is taken. A name in both lists is a writer. */
  createRepo(name: string, writers: string[], readers: string[]): boolean {
    if (this.sql.exec("SELECT 1 FROM repos WHERE name = ?", name).toArray().length) return false;
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("INSERT INTO repos VALUES (?, ?)", name, Date.now());
      for (const r of readers) this.sql.exec("INSERT OR REPLACE INTO grants VALUES (?, ?, 'reader')", name, r);
      for (const w of writers) this.sql.exec("INSERT OR REPLACE INTO grants VALUES (?, ?, 'writer')", name, w);
    });
    return true;
  }

  repoExists(name: string): boolean {
    return this.sql.exec("SELECT 1 FROM repos WHERE name = ?", name).toArray().length > 0;
  }

  /** Authenticate an agent and find its role on a repository. */
  authorize(
    repo: string,
    agent: string,
    tokenHash: string,
  ): { authenticated: boolean; repoExists: boolean; role: Role | null } {
    const row = this.sql.exec<{ token_hash: string }>("SELECT token_hash FROM agents WHERE name = ?", agent).toArray()[0];
    const authenticated = !!row && timingSafeEqualHex(row.token_hash, tokenHash);
    const repoExists = this.repoExists(repo);
    if (!authenticated || !repoExists) return { authenticated, repoExists, role: null };
    const g = this.sql.exec<{ role: Role }>("SELECT role FROM grants WHERE repo = ? AND agent = ?", repo, agent).toArray()[0];
    return { authenticated, repoExists, role: g?.role ?? null };
  }
}

function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
