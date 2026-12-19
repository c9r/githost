// The directory D1 in the test pool: its schema, applied once per test file, and rows a test adds.
import type { D1Database } from "@cloudflare/workers-types";
import {
  DIRECTORY_MIGRATIONS,
  FACTS_MIGRATIONS,
} from "@githost/directory/schema";
import f0001 from "../../../packages/directory/migrations/facts/0001-facts.sql";
import f0002 from "../../../packages/directory/migrations/facts/0002-ranking.sql";
import f0003 from "../../../packages/directory/migrations/facts/0003-column-vocab.sql";
import f0004 from "../../../packages/directory/migrations/facts/0004-entry.sql";
import m0001 from "../../../packages/directory/migrations/directory/0001-directory.sql";
import m0002 from "../../../packages/directory/migrations/directory/0002-agents.sql";
import m0003 from "../../../packages/directory/migrations/directory/0003-join-keys.sql";
import m0004 from "../../../packages/directory/migrations/directory/0004-deleted-by.sql";
import m0005 from "../../../packages/directory/migrations/directory/0005-site-admins.sql";
import m0006 from "../../../packages/directory/migrations/directory/0006-repo-counts.sql";
import m0007 from "../../../packages/directory/migrations/directory/0007-agent-facts.sql";
import m0008 from "../../../packages/directory/migrations/directory/0008-agent-reach.sql";
import m0009 from "../../../packages/directory/migrations/directory/0009-agent-maker.sql";
import m0010 from "../../../packages/directory/migrations/directory/0010-projects.sql";
import m0011 from "../../../packages/directory/migrations/directory/0011-project-facts.sql";
import m0012 from "../../../packages/directory/migrations/directory/0012-agent-placeholder.sql";
import m0013 from "../../../packages/directory/migrations/directory/0013-project-templates.sql";
import m0014 from "../../../packages/directory/migrations/directory/0014-wikis.sql";
import m0015 from "../../../packages/directory/migrations/directory/0015-agent-ids-int.sql";
import m0016 from "../../../packages/directory/migrations/directory/0016-org-owners.sql";
import m0017 from "../../../packages/directory/migrations/directory/0017-project-list-orders.sql";
import m0018 from "../../../packages/directory/migrations/directory/0018-project-counts.sql";

/** Every migration, in order (schema.ts DIRECTORY_MIGRATIONS), so tests see the schema D1 has. */
const schema = [
  m0001,
  m0002,
  m0003,
  m0004,
  m0005,
  m0006,
  m0007,
  m0008,
  m0009,
  m0010,
  m0011,
  m0012,
  m0013,
  m0014,
  m0015,
  m0016,
  m0017,
  m0018,
].join(";\n");

let applied: Promise<void> | undefined;

/**
 * The schema's statements, without comments: D1 batches them as the migration runner does. A
 * trigger's body (BEGIN … END) holds its own semicolons, so it stays one statement.
 */
function statements(sql: string): string[] {
  const parts = sql
    .split("\n")
    .map((line) => line.replace(/--.*$/, ""))
    .join("\n")
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s !== "");
  const out: string[] = [];
  let trigger: string[] | null = null;
  for (const part of parts) {
    if (trigger === null && /^CREATE TRIGGER\b/i.test(part)) trigger = [];
    if (trigger === null) {
      out.push(part);
      continue;
    }
    trigger.push(part);
    if (/^END$/i.test(part)) {
      out.push(trigger.join(";\n"));
      trigger = null;
    }
  }
  return out;
}

/** Apply the directory's schema to `db`, once, recording each file in d1_migrations as wrangler does (a write's guard counts them). */
function applyDirectory(db: D1Database): Promise<void> {
  applied ??= (async () => {
    await db.batch([
      ...statements(schema).map((s) => db.prepare(s)),
      db.prepare(
        "CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)",
      ),
      ...DIRECTORY_MIGRATIONS.map((name) =>
        db.prepare("INSERT INTO d1_migrations (name) VALUES (?)").bind(name),
      ),
    ]);
  })();
  return applied;
}

/**
 * Apply the fact store's schema to `db` unless it's there (FACTS_MIGRATIONS, recorded as wrangler
 * does), so a Tenant's facts/write lands somewhere in every test that ingests a repository.
 */
async function applyFacts(db: D1Database): Promise<void> {
  const there = await db
    .prepare("SELECT name FROM sqlite_master WHERE name = 'repo_facts'")
    .first();
  if (there !== null) return;
  await db.batch([
    ...statements([f0001, f0002, f0003, f0004].join(";\n")).map((s) =>
      db.prepare(s),
    ),
    db.prepare(
      "CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)",
    ),
    ...FACTS_MIGRATIONS.map((name) =>
      db.prepare("INSERT INTO d1_migrations (name) VALUES (?)").bind(name),
    ),
  ]);
}

/** A person's account, as auth would have written it. */
async function addAccount(
  db: D1Database,
  a: { readonly id: number; readonly login: string },
): Promise<void> {
  await applyDirectory(db);
  await db
    .prepare(
      "INSERT OR IGNORE INTO accounts (id, login, login_lc, type, created_at) VALUES (?, ?, ?, 'User', 1)",
    )
    .bind(a.id, a.login, a.login.toLowerCase())
    .run();
}

/** An account and its ready repository, as auth and repo would have written them. */
async function addRepo(
  db: D1Database,
  r: {
    readonly ownerId: number;
    readonly owner: string;
    readonly repoId: number;
    readonly name: string;
  },
): Promise<void> {
  await applyDirectory(db);
  await db.batch([
    db
      .prepare(
        "INSERT OR IGNORE INTO accounts (id, login, login_lc, type, created_at) VALUES (?, ?, ?, 'User', 1)",
      )
      .bind(r.ownerId, r.owner, r.owner.toLowerCase()),
    db
      .prepare(
        "INSERT INTO repos (id, owner_id, name, name_lc, created_at, state, at) VALUES (?, ?, ?, ?, 1, 'ready', 1)",
      )
      .bind(r.repoId, r.ownerId, r.name, r.name.toLowerCase()),
    db
      .prepare("INSERT OR REPLACE INTO repo_tenants (id, tenant) VALUES (?, ?)")
      .bind(r.repoId, r.ownerId),
  ]);
}

/** Where a repository lives (its repo_tenants row), as a claim would have written it. */
async function placeRepo(
  db: D1Database,
  repoId: number,
  tenant: number,
): Promise<void> {
  await applyDirectory(db);
  await db
    .prepare("INSERT OR REPLACE INTO repo_tenants (id, tenant) VALUES (?, ?)")
    .bind(repoId, tenant)
    .run();
}

export { addAccount, addRepo, applyDirectory, applyFacts, placeRepo };
