// D1 migrations, applied by the database's writer DO (the owner's backend-d1 practice; program
// reads.md): the Registry owns DB_ACCOUNTS (DB_INDEX went with the Index DO in v0.2.0). The DO records each file it
// applied in its own SQLite (src/migrate.ts's `_migrations`, aspect "d1:<db>"), so a started DO
// knows without asking D1, and only a DO behind the bundled files makes D1 calls.
//
// Files: migrations/d1-<db>/NNNN-name.sql, bundled as text. The rules of docs/selfhost/upgrading.md hold:
// append-only (never edit or renumber one that has landed), expand then contract. Each file runs
// as one batch() (atomic) and must be safe to run again (IF NOT EXISTS …): the DO can stop between
// D1's commit and its record. Statements end with `;` at the end of a line.

import type { D1Database, SqlStorage } from "@cloudflare/workers-types";
import { appliedMigrations, recordMigration } from "./migrate";
import accounts0001 from "../migrations/d1-accounts/0001-registry.sql";
import accounts0002 from "../migrations/d1-accounts/0002-repos-fts.sql";
import accounts0003 from "../migrations/d1-accounts/0003-tenants.sql";
import accounts0004 from "../migrations/d1-accounts/0004-contract.sql";
import accounts0005 from "../migrations/d1-accounts/0005-signin.sql";
import accounts0006 from "../migrations/d1-accounts/0006-creator.sql";
import accounts0007 from "../migrations/d1-accounts/0007-retired.sql";
import accounts0008 from "../migrations/d1-accounts/0008-reach.sql";
import accounts0009 from "../migrations/d1-accounts/0009-lookups.sql";
import accounts0010 from "../migrations/d1-accounts/0010-recency.sql";
import accounts0011 from "../migrations/d1-accounts/0011-kinds.sql";

export interface D1Migration {
  version: number;
  name: string;
  sql: string;
}

/** Each database's files, in order (versions from 1, climbing by 1). */
export const D1_MIGRATIONS = {
  accounts: [
    { version: 1, name: "registry", sql: accounts0001 },
    { version: 2, name: "repos-fts", sql: accounts0002 },
    { version: 3, name: "tenants", sql: accounts0003 },
    { version: 4, name: "contract", sql: accounts0004 },
    { version: 5, name: "signin", sql: accounts0005 },
    { version: 6, name: "creator", sql: accounts0006 },
    { version: 7, name: "retired", sql: accounts0007 },
    { version: 8, name: "reach", sql: accounts0008 },
    { version: 9, name: "lookups", sql: accounts0009 },
    { version: 10, name: "recency", sql: accounts0010 },
    { version: 11, name: "kinds", sql: accounts0011 },
  ],
} as const satisfies Record<string, readonly D1Migration[]>;

export type D1Name = keyof typeof D1_MIGRATIONS;

/** The aspect a database's files are recorded under in its writer DO. */
export const d1Aspect = (name: D1Name) => `d1:${name}`;

/** A file's statements: `--` comment lines dropped, split at `;` ending a line. */
export function statements(file: string): string[] {
  return file
    .split("\n")
    .filter((l) => !l.trimStart().startsWith("--"))
    .join("\n")
    .split(/;\s*$/m)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** The highest version of `name` this DO has applied (0: none). */
export function d1Version(sql: SqlStorage, name: D1Name): number {
  const done = appliedMigrations(sql);
  let v = 0;
  for (const m of D1_MIGRATIONS[name])
    if (done.has(`${d1Aspect(name)}/${m.version}`)) v = m.version;
  return v;
}

/**
 * Bring `db` up to its bundled files (one batch per file not yet recorded) and record each in the
 * DO's SQLite. Bounded: the number of bundled files, and no D1 call once current. Records this
 * code doesn't know (a newer githost's, after a rollback) are left alone. Returns the version.
 */
export async function migrateD1(
  sql: SqlStorage,
  db: D1Database,
  name: D1Name,
): Promise<number> {
  const aspect = d1Aspect(name);
  const done = appliedMigrations(sql);
  for (const m of D1_MIGRATIONS[name]) {
    if (done.has(`${aspect}/${m.version}`)) continue;
    await db.batch(statements(m.sql).map((s) => db.prepare(s)));
    recordMigration(sql, { aspect, version: m.version, name: m.name });
  }
  return d1Version(sql, name);
}
