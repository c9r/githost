import type {
  DurableObjectStorage,
  SqlStorage,
} from "@cloudflare/workers-types";
/**
 * Schema migrations for Durable Object SQLite (docs/selfhost/upgrading.md).
 *
 * A Durable Object's tables belong to aspects (a Repo DO holds refs, collab, ci, provenance,
 * access, …), and each aspect keeps its own numbered, append-only list of migrations. The object
 * records every (aspect, version) it has applied in `_migrations`; when the list has changed since
 * the object last woke (`Schema`, below), `applyAspectMigrations` runs the entries it hasn't
 * recorded, in the order given, each in its own
 * transaction together with its record: an entry happens whole or not at all, and once per object.
 * Aspects evolve without coordinating version numbers; the composing class's list (the spread of
 * every aspect's entries) gives the order, so an entry that needs another aspect's change comes
 * after it.
 *
 * The rules (docs/selfhost/upgrading.md has them with their reasons):
 * - **Append only.** An entry that has shipped is never edited, renumbered or removed: objects
 *   that applied it never run it again, so an edit reaches only new objects and the two drift
 *   apart. A change is a new entry, with the aspect's next version.
 * - **One release at a time.** A release reads what its own entries made; githost keeps no
 *   compatibility with the release before it, and the way back from an upgrade is a backup taken
 *   before it, not `wrangler rollback`. So a rename or a drop lands with the code that stops
 *   reading the old shape.
 * - **Bounded.** An entry runs in one object's start, so it may only do work bounded by that
 *   object's own rows. Anything reaching other objects, D1 or R2 goes through the alarm or a
 *   queue, in pages.
 *
 * Where an entry lives (apps/repo's practice, which platform-lead approved): each aspect keeps its
 * SQL in `migrations/<aspect>/NNNN-<name>.sql`, one file per entry and numbered as its version,
 * imported as text (the Workers' Text rule for .sql files, config/wrangler-config.ts) and listed in
 * its `<aspect>-sql.ts` as `{ aspect, version, name, sql }`. A file is an entry, so it is never
 * edited once shipped either. A `run` entry is for what SQL can't say, and upgrading.md's "schema,
 * not data" holds for it as for SQL: githost runs no data migration.
 */

/** One migration of one aspect: SQL (one or more statements), or a function for what SQL can't say. */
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
 * Recorded entries this code doesn't know (state from a newer githost) are left alone: nothing
 * promises this code can serve that state, and refusing to start wouldn't make it so. Returns the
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

/**
 * Whether this object's storage has table `name`: a read of the schema, which writes nothing. A
 * Domain asks before migrating, so a request that reaches an object nobody constructed (an id
 * that names nothing) leaves no storage behind (backend-domain: construction is explicit).
 */
export function hasTable(sql: SqlStorage, name: string): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
        name,
      )
      .toArray().length > 0
  );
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

/**
 * The schema version of a class's list: a hash of every entry's identity, in order. Any change to
 * the list (an entry added, or under githost's no-compatibility rule, one edited or removed) moves
 * it, which is all the wake check needs to know. 32-bit FNV-1a, never 0.
 */
export function schemaVersion(list: readonly Migration[]): number {
  let h = 0x811c9dc5;
  for (const m of list) {
    const id = m.aspect + "/" + String(m.version) + "/" + m.name + "\n";
    for (let i = 0; i < id.length; i++) {
      h ^= id.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
  }
  return h === 0 ? 1 : h;
}

const VERSION_TABLE =
  "CREATE TABLE IF NOT EXISTS _schema (name TEXT PRIMARY KEY, version INTEGER NOT NULL) WITHOUT ROWID";

/** `read` where its table exists; `absent` where it doesn't (which reads 0 rows). */
function unlessNoTable<T>(read: () => T, absent: T): T {
  try {
    return read();
  } catch (error) {
    if (String(error).includes("no such table")) return absent;
    throw error;
  }
}

/** Schema `name`'s version row: 1 row read, or 0 where there's none or no `_schema` table. */
function storedVersion(sql: SqlStorage, name: string): number | undefined {
  return unlessNoTable(
    () =>
      sql
        .exec<{ version: number }>(
          "SELECT version FROM _schema WHERE name = ?",
          name,
        )
        .toArray()[0]?.version,
    undefined,
  );
}

/** Whether `_migrations` records any entry of these aspects (a primary-key probe per aspect). */
function recordedAny(sql: SqlStorage, aspects: readonly string[]): boolean {
  return unlessNoTable(
    () =>
      sql
        .exec(
          "SELECT 1 FROM _migrations WHERE aspect IN (SELECT value FROM json_each(?)) LIMIT 1",
          JSON.stringify(aspects),
        )
        .toArray().length > 0,
    false,
  );
}

/** A Schema's name (its version row's key) and what applies its list. */
export interface SchemaOptions {
  readonly name?: string;
  readonly apply?: Apply;
}

/** What brings storage up to a list (applyAspectMigrations, or a Domain's wrapper of it). */
export type Apply = (
  storage: DurableObjectStorage,
  list: readonly Migration[],
) => unknown;

/**
 * A Durable Object's schema, checked once per wake (MECHANISMS.md rule 2, backend-domain's
 * "migrations on every wake"). The first `built()` of a wake reads one row, `_schema`'s version,
 * and compares it with this build's (`schemaVersion` of the list); only when they differ does it
 * read `_migrations` and apply what's new. The answer is held in memory, so every later request
 * of the wake pays nothing for the schema: a deploy restarts every object, so new code always
 * starts with a fresh check.
 *
 * An object nobody constructed has no version row and no `_migrations` of the list's aspects:
 * `built()` says false and writes nothing, so a stray request (an id that names nothing) leaves no
 * storage behind (backend-domain: construction is an explicit POST). Construction calls `build()`.
 * An object with the list's aspects in `_migrations` but no version row (one an older githost
 * made, or a test that applied its migrations directly) is built: its new entries apply and the row
 * is written.
 *
 * The row is keyed by `name`, so one object may hold more than one schema (a keys object holds a
 * repository's keys, a level's codespace secrets, or both), each checked and built on its own.
 *
 * Measured in workerd: `PRAGMA user_version` would do it in no rows, but Durable Object SQLite
 * refuses it (SQLITE_AUTH); a `sqlite_master` lookup (the old hasTable) reads every table and
 * index the object has, about 200 rows on a Repo. One row it is.
 */
export class Schema {
  readonly #storage: DurableObjectStorage;
  readonly #list: readonly Migration[];
  readonly #name: string;
  readonly #apply: Apply;
  /** True once this wake has seen the schema current; never caches false (construction flips it). */
  #current = false;

  /**
   * `name` keys the version row (one per schema an object holds; "domain" for a Domain's own).
   * `apply` runs the list when the version moved: `applyAspectMigrations` unless the Domain wraps
   * it (a Repo keeps an export snapshot whole through its migrations, ExportOps.migrate).
   */
  constructor(
    storage: DurableObjectStorage,
    list: readonly Migration[],
    { name = "domain", apply = applyAspectMigrations }: SchemaOptions = {},
  ) {
    this.#storage = storage;
    this.#list = list;
    this.#name = name;
    this.#apply = apply;
  }

  /**
   * Whether this object was constructed, its schema brought current if so. One row read on the
   * wake's first call; none after. An unconstructed object reads at most a probe of
   * `_migrations` per aspect on each call, and writes nothing.
   */
  built(): boolean {
    if (this.#current) return true;
    const sql = this.#storage.sql;
    const stored = storedVersion(sql, this.#name);
    if (stored === schemaVersion(this.#list)) {
      this.#current = true;
      return true;
    }
    if (
      stored === undefined &&
      !recordedAny(sql, [...new Set(this.#list.map((m) => m.aspect))])
    )
      return false;
    this.build();
    return true;
  }

  /**
   * Construction (or a version that moved): apply every entry not yet recorded and record the
   * version. Idempotent; costs the `_migrations` read only when the version isn't current.
   */
  build(): void {
    if (this.#current) return;
    const sql = this.#storage.sql;
    const want = schemaVersion(this.#list);
    if (storedVersion(sql, this.#name) !== want) {
      this.#apply(this.#storage, this.#list);
      sql.exec(VERSION_TABLE);
      sql.exec(
        "INSERT INTO _schema (name, version) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET version = excluded.version",
        this.#name,
        want,
      );
    }
    this.#current = true;
  }

  /** After `storage.deleteAll()` (or a restore that replaced the tables): check again next time. */
  forget(): void {
    this.#current = false;
  }
}
