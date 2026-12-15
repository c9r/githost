// D1's schema: the bundled migration files, and how they are applied: by applyD1 below, which
// production's deploy reaches right after the code goes out (`pnpm selfhost`'s POST
// /-/setup/migrate, src/mirror-sync.ts), local serve through /internal/mirror/sync, and the tests
// through test/d1-setup.ts. Until it has run, every directory write refuses (503 "upgrading") and
// changes nothing. Each file is recorded by name in D1's own `d1_migrations` (wrangler's table), so
// D1 is the authority on its schema: no DO records it.
//
// Files: migrations/d1-<db>/NNNN-name.sql, bundled as text. The rules of docs/selfhost/upgrading.md hold:
// append-only (never edit, renumber or remove one that has landed, and never delete a row of
// d1_migrations: every write's schema guard counts them), expand then contract. Statements end
// with `;` at the end of a line.

import type { D1Database } from "@cloudflare/workers-types";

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
import accounts0012 from "../migrations/d1-accounts/0012-direct.sql";
import accounts0013 from "../migrations/d1-accounts/0013-fts-on-text.sql";

export interface D1Migration {
  version: number;
  /** The file's name, as wrangler records it in d1_migrations. */
  name: string;
  sql: string;
}

/** Each database's files, in order (versions from 1, climbing by 1). */
export const D1_MIGRATIONS = {
  accounts: [
    { version: 1, name: "0001-registry.sql", sql: accounts0001 },
    { version: 2, name: "0002-repos-fts.sql", sql: accounts0002 },
    { version: 3, name: "0003-tenants.sql", sql: accounts0003 },
    { version: 4, name: "0004-contract.sql", sql: accounts0004 },
    { version: 5, name: "0005-signin.sql", sql: accounts0005 },
    { version: 6, name: "0006-creator.sql", sql: accounts0006 },
    { version: 7, name: "0007-retired.sql", sql: accounts0007 },
    { version: 8, name: "0008-reach.sql", sql: accounts0008 },
    { version: 9, name: "0009-lookups.sql", sql: accounts0009 },
    { version: 10, name: "0010-recency.sql", sql: accounts0010 },
    { version: 11, name: "0011-kinds.sql", sql: accounts0011 },
    { version: 12, name: "0012-direct.sql", sql: accounts0012 },
    { version: 13, name: "0013-fts-on-text.sql", sql: accounts0013 },
  ],
} as const satisfies Record<string, readonly D1Migration[]>;

export type D1Name = keyof typeof D1_MIGRATIONS;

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

/** How many files a database's code expects applied: every directory write's schema guard. */
export const d1Expected = (name: D1Name) => D1_MIGRATIONS[name].length;

const TRACK =
  "CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)";

/**
 * Bring `db` up to its bundled files: every file not yet recorded, with its record, in one batch
 * (atomic: a file is applied with its record or not at all). Local serve and the tests call it;
 * production's deploy calls it through /-/setup/migrate. Three subrequests whatever the
 * number of files; none of them writes once current. Records this code doesn't know (a newer
 * githost's, after a rollback) are left alone. Returns how many files are recorded.
 */
export async function applyD1(db: D1Database, name: D1Name): Promise<number> {
  await db.prepare(TRACK).run();
  const done = new Set(
    (
      await db.prepare("SELECT name FROM d1_migrations").all<{ name: string }>()
    ).results.map((r) => r.name),
  );
  const todo = D1_MIGRATIONS[name].filter((m) => !done.has(m.name));
  if (todo.length > 0)
    await db.batch(
      todo.flatMap((m) => [
        ...statements(m.sql).map((s) => db.prepare(s)),
        db.prepare("INSERT INTO d1_migrations (name) VALUES (?)").bind(m.name),
      ]),
    );
  return done.size + todo.length;
}
