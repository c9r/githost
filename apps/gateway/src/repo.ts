import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env";
import { ZERO_ID } from "./wire";

export type RefRow = {
  name: string;
  oid: string;
  peeled: string | null;
}

export interface Update {
  ref: string;
  old: string;
  new: string;
  /** For annotated tags: the object the tag points to, finally. */
  peeled?: string | null;
}

export type PackRow = {
  key: string;
  objects: number;
  bytes: number;
  /** Objects earlier packs already hold; packs with none can be streamed back to back. */
  duplicates: number;
};

export type LogEntry = {
  agent: string;
  ref: string;
  old: string;
  new: string;
}

/**
 * One per repository (idFromName(repo)): refs, the attributed ref log, accepted packs.
 * Ref updates are compare-and-swap inside one synchronous transaction, so concurrent pushes
 * serialize here and a stale `old` is refused rather than overwritten.
 */
export class Repo extends DurableObject<Env> {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS refs (
        name TEXT PRIMARY KEY,
        oid TEXT NOT NULL,
        peeled TEXT
      );
      CREATE TABLE IF NOT EXISTS ref_log (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        agent TEXT NOT NULL,
        ref TEXT NOT NULL,
        old TEXT NOT NULL,
        new TEXT NOT NULL,
        at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS packs (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        key TEXT NOT NULL UNIQUE,
        objects INTEGER NOT NULL,
        bytes INTEGER NOT NULL,
        duplicates INTEGER NOT NULL DEFAULT 1,
        agent TEXT NOT NULL,
        at INTEGER NOT NULL
      );
    `);
  }

  state(): { refs: RefRow[]; head: string | null; packs: string[] } {
    const refs = this.sql.exec<RefRow>("SELECT name, oid, peeled FROM refs ORDER BY name").toArray();
    const names = new Set(refs.map((r) => r.name));
    const head =
      ["refs/heads/main", "refs/heads/master"].find((n) => names.has(n)) ??
      refs.find((r) => r.name.startsWith("refs/heads/"))?.name ??
      null;
    const packs = this.sql.exec<{ key: string }>("SELECT key FROM packs ORDER BY seq").toArray().map((p) => p.key);
    return { refs, head, packs };
  }

  addPack(key: string, objects: number, bytes: number, duplicates: number, agent: string): void {
    this.sql.exec(
      "INSERT INTO packs (key, objects, bytes, duplicates, agent, at) VALUES (?, ?, ?, ?, ?, ?)",
      key, objects, bytes, duplicates, agent, Date.now(),
    );
  }

  packList(): PackRow[] {
    return this.sql.exec<PackRow>("SELECT key, objects, bytes, duplicates FROM packs ORDER BY seq").toArray();
  }

  /** Compare-and-swap each ref; with `atomic`, all succeed or none do. Returns an error per ref or null. */
  update(agent: string, updates: Update[], atomic: boolean): { ref: string; error: string | null }[] {
    return this.ctx.storage.transactionSync(() => {
      const results = updates.map((u) => {
        const cur = this.sql.exec<{ oid: string }>("SELECT oid FROM refs WHERE name = ?", u.ref).toArray()[0]?.oid ?? ZERO_ID;
        if (cur !== u.old) {
          return { ref: u.ref, error: cur === ZERO_ID ? "stale info (ref was deleted)" : "stale info (fetch first)" };
        }
        return { ref: u.ref, error: null as string | null };
      });
      if (atomic && results.some((r) => r.error)) {
        return results.map((r) => ({ ref: r.ref, error: r.error ?? "atomic push failed" }));
      }
      const now = Date.now();
      updates.forEach((u, i) => {
        if (results[i].error) return;
        if (u.new === ZERO_ID) this.sql.exec("DELETE FROM refs WHERE name = ?", u.ref);
        else this.sql.exec("INSERT OR REPLACE INTO refs VALUES (?, ?, ?)", u.ref, u.new, u.peeled ?? null);
        this.sql.exec("INSERT INTO ref_log (agent, ref, old, new, at) VALUES (?, ?, ?, ?, ?)", agent, u.ref, u.old, u.new, now);
      });
      return results;
    });
  }

  log(): LogEntry[] {
    return this.sql.exec<LogEntry>("SELECT agent, ref, old, new FROM ref_log ORDER BY seq").toArray();
  }
}
