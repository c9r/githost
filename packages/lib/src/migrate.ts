import type {
  DurableObjectStorage,
  SqlStorage,
} from "@cloudflare/workers-types";
/**
 * Schema migrations for Durable Object SQLite (docs/selfhost/upgrading.md).
 *
 * A Durable Object's tables belong to aspects (a Repo DO holds refs, collab, ci, provenance,
 * access, …), and each aspect keeps its own numbered, append-only list of migrations. The object
 * records every (aspect, version) it has applied in `_migrations`; on every start
 * `applyAspectMigrations` runs the entries it hasn't recorded, in the order given, each in its own
 * transaction together with its record: an entry happens whole or not at all, and once per object.
 * Aspects evolve without coordinating version numbers; the composing class's list (the spread of
 * every aspect's entries) gives the order, so an entry that needs another aspect's change comes
 * after it.
 *
 * The rules (why: an instance's data must survive every upgrade, and a rollback):
 * - **Append only.** An entry that has shipped is never edited, renumbered or removed: objects
 *   that applied it never run it again, so an edit reaches only new objects and the two drift
 *   apart. A change is a new entry, with the aspect's next version.
 * - **Expand, then contract.** A release's entries leave data the previous release can still
 *   serve (`wrangler rollback` brings back old code, not old schema): add tables, add columns
 *   with defaults, backfill. Renames and drops wait for a later release, after nothing reads the
 *   old shape.
 * - **Bounded.** An entry runs in one object's start, so it may only do work bounded by that
 *   object's own rows. Anything reaching other objects, D1 or R2 goes through the alarm or a
 *   queue, in pages.
 *
 * Where an entry lives (apps/repo's practice, which platform-lead approved): each aspect keeps its
 * SQL in `migrations/<aspect>/NNNN-<name>.sql`, one file per entry and numbered as its version,
 * imported as text (the Workers' Text rule for .sql files, config/wrangler-config.ts) and listed in
 * its `<aspect>-sql.ts` as `{ aspect, version, name, sql }`. A file is an entry, so it is never
 * edited once shipped either. A `run` entry is for what SQL can't say (a backfill that computes).
 *
 * The gateway's aspects that existed before versions began (githost 50c603ee) have a version 1
 * that is the code that made their tables then (`baseline`: `CREATE TABLE IF NOT EXISTS` and
 * try/catch ALTERs), idempotent, so state written by any earlier githost upgrades through it. A
 * new Worker's aspects have no such state and start with a .sql file.
 */

/** One migration of one aspect: SQL (one or more statements), or a function for a backfill. */
export type Migration = MigrationRef &
  ({ sql: string } | { run: (storage: DurableObjectStorage) => void });

const TABLE =
  "CREATE TABLE IF NOT EXISTS _migrations (aspect TEXT NOT NULL, version INTEGER NOT NULL, name TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (aspect, version))";

/** The (aspect, version) pairs this object has applied, as "aspect/version". */
export function appliedMigrations(sql: SqlStorage): Set<string> {
  sql.exec(TABLE);
  return new Set(
    sql
      .exec<{ aspect: string; version: number }>(
        "SELECT aspect, version FROM _migrations",
      )
      .toArray()
      .map((r) => r.aspect + "/" + r.version),
  );
}

/** A migration's identity: what `_migrations` records of it. */
export interface MigrationRef {
  readonly aspect: string;
  readonly version: number;
  readonly name: string;
}

/** Record an applied migration (for runners of their own, such as a DO's D1 migrations). */
export function recordMigration(sql: SqlStorage, m: MigrationRef): void {
  sql.exec(TABLE);
  sql.exec(
    "INSERT OR IGNORE INTO _migrations (aspect, version, name, at) VALUES (?, ?, ?, ?)",
    m.aspect,
    m.version,
    m.name,
    Date.now(),
  );
}

/**
 * Check a class's list: versions of each aspect start at 1 and climb by 1, in order. A mistake
 * here (a duplicate, a gap) would silently skip or repeat a migration, so it throws.
 */
export function checkMigrations(list: readonly Migration[]): void {
  const next = new Map<string, number>();
  for (const m of list) {
    const want = next.get(m.aspect) ?? 1;
    if (m.version !== want)
      throw new Error(
        `migrations: ${m.aspect} version ${m.version} where ${want} was due (${m.name})`,
      );
    next.set(m.aspect, want + 1);
  }
}

const checked = new WeakSet<readonly Migration[]>();

/**
 * Bring this object's storage up to `list`: apply each entry not yet recorded, in order, each in
 * one transaction with its record. Idempotent and cheap when there is nothing new (one SELECT).
 * Recorded entries this code doesn't know (state from a newer githost, after a rollback) are
 * left alone: expand-then-contract means this code can still serve that state. Returns the
 * entries applied.
 */
export function applyAspectMigrations(
  storage: DurableObjectStorage,
  list: readonly Migration[],
): Migration[] {
  if (!checked.has(list)) {
    checkMigrations(list);
    checked.add(list);
  }
  const sql = storage.sql;
  const done = appliedMigrations(sql);
  const applied: Migration[] = [];
  for (const m of list) {
    if (done.has(m.aspect + "/" + m.version)) continue;
    storage.transactionSync(() => {
      if ("sql" in m) sql.exec(m.sql);
      else m.run(storage);
      recordMigration(sql, m);
    });
    applied.push(m);
  }
  return applied;
}

/** For frozen version-1 entries: a statement that may already have been applied (an ADD COLUMN). */
export function tryExec(sql: SqlStorage, stmt: string): void {
  try {
    sql.exec(stmt);
  } catch {
    // already there
  }
}

/** Version 1 of an aspect from before versions began: its old idempotent schema code, frozen. */
export const baseline = (
  aspect: string,
  run: (storage: DurableObjectStorage) => void,
): Migration => ({ aspect, version: 1, name: "baseline", run });
