-- D1 is the directory's source of truth (program projects/platform/notebooks/registry-design.md):
-- every directory write is one batch from whoever makes the change, and the Registry DO is gone.
-- Every instance that runs this is fresh (existing ones cross by backup and restore), so the
-- tables it rebuilds are empty; it's still written as a rebuild (create, copy, drop, rename), the
-- way SQLite adds AUTOINCREMENT. No BEGIN/COMMIT (D1 runs a file as one batch).

PRAGMA defer_foreign_keys = on;

-- ALTER … RENAME checks views and triggers that name the tables: drop them first.
DROP VIEW IF EXISTS agents;
DROP TRIGGER IF EXISTS repo_recency_repo;
DROP TRIGGER IF EXISTS repo_recency_ai;
DROP TRIGGER IF EXISTS repo_recency_au;

-- The storage epoch (selfhost's required move): written only when the directory is empty, so an
-- in-place rerun over existing accounts can never mark them as moved. Before the seed below.
CREATE TABLE IF NOT EXISTS instance_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
INSERT INTO instance_meta (k, v) SELECT 'storage_epoch', 'd1' WHERE NOT EXISTS (SELECT 1 FROM accounts);

-- Accounts: ids from AUTOINCREMENT (never reused), under 2^40 (owned agents' blocks start there).
CREATE TABLE accounts_d1 (
  id INTEGER PRIMARY KEY AUTOINCREMENT CHECK (id < 1099511627776),
  login_lc TEXT NOT NULL UNIQUE,
  login TEXT NOT NULL,
  type TEXT NOT NULL,
  owner TEXT,
  site_admin INTEGER NOT NULL DEFAULT 0,
  revoked INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  creator_id INTEGER,
  retired_at INTEGER,
  login_v INTEGER NOT NULL DEFAULT 0
);
INSERT INTO accounts_d1 (id, login_lc, login, type, owner, site_admin, revoked, created_at, creator_id, retired_at)
  SELECT id, login_lc, login, type, owner, site_admin, revoked, created_at, creator_id, retired_at FROM accounts;
DROP TABLE accounts;
ALTER TABLE accounts_d1 RENAME TO accounts;
CREATE INDEX IF NOT EXISTS accounts_creator ON accounts(creator_id);
CREATE INDEX IF NOT EXISTS accounts_admins ON accounts(login_lc) WHERE site_admin = 1;
CREATE INDEX IF NOT EXISTS accounts_owner_lc ON accounts(lower(owner)) WHERE owner IS NOT NULL;

-- Repositories: the owner by id too (a later rename of the owner is one statement), the name's
-- lower case for (owner_id, name_lc), and a state for creates and deletes that span the Repo DO
-- (pending until its DO is set up, deleting until its DO is gone; the sweep settles the rest).
CREATE TABLE repos_d1 (
  id INTEGER PRIMARY KEY AUTOINCREMENT CHECK (id < 1099511627776),
  full_name_lc TEXT NOT NULL UNIQUE,
  owner TEXT NOT NULL,
  owner_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  name_lc TEXT NOT NULL,
  handle TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'ready' CHECK (state IN ('pending', 'ready', 'deleting')),
  at INTEGER NOT NULL DEFAULT 0
);
INSERT INTO repos_d1 (id, full_name_lc, owner, owner_id, name, name_lc, handle, created_at)
  SELECT r.id, r.full_name_lc, r.owner, coalesce(a.id, 0), r.name, lower(r.name), r.handle, r.created_at
  FROM repos r LEFT JOIN accounts a ON a.login_lc = lower(r.owner);
DROP TABLE repos;
ALTER TABLE repos_d1 RENAME TO repos;
CREATE UNIQUE INDEX IF NOT EXISTS repos_owner_name ON repos(owner_id, name_lc);
CREATE INDEX IF NOT EXISTS repos_handle_lc ON repos(lower(handle));
CREATE INDEX IF NOT EXISTS repos_owner_lc ON repos(lower(owner));
CREATE INDEX IF NOT EXISTS repos_unsettled ON repos(state, at) WHERE state != 'ready';

CREATE TRIGGER IF NOT EXISTS repo_recency_ai AFTER INSERT ON repo_facts BEGIN INSERT OR REPLACE INTO repo_recency (id, at) VALUES (new.id, coalesce(new.pushed_at, (SELECT created_at FROM repos WHERE id = new.id), 0)); END;
CREATE TRIGGER IF NOT EXISTS repo_recency_au AFTER UPDATE OF pushed_at ON repo_facts BEGIN INSERT OR REPLACE INTO repo_recency (id, at) VALUES (new.id, coalesce(new.pushed_at, (SELECT created_at FROM repos WHERE id = new.id), 0)); END;
CREATE TRIGGER IF NOT EXISTS repo_recency_repo AFTER INSERT ON repos BEGIN UPDATE repo_recency SET at = coalesce((SELECT pushed_at FROM repo_facts WHERE id = new.id), new.created_at) WHERE id = new.id; END;
CREATE VIEW IF NOT EXISTS agents AS SELECT login AS name, login_lc AS name_lc, CASE type WHEN 'Bot' THEN 'agent' ELSE 'user' END AS kind, site_admin AS admin, revoked, created_at FROM accounts WHERE type != 'Organization';

-- What only the Registry held: visibility by event seq (a late change never undoes a newer one),
-- the facts' version, invites, one-time sign-in links, and the identities' email index.
CREATE TABLE IF NOT EXISTS repo_vis (id INTEGER PRIMARY KEY, seq INTEGER NOT NULL, public INTEGER NOT NULL);
ALTER TABLE repo_facts ADD COLUMN state_v INTEGER NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS SignInInvite (
  email TEXT PRIMARY KEY,
  invitedBy TEXT NOT NULL,
  createdAt INTEGER NOT NULL,
  usedBy TEXT,
  usedAt INTEGER
);
CREATE INDEX IF NOT EXISTS SignInIdentityEmail ON SignInIdentity (email);
-- One-time sign-in links (src/signin/): an administrator issues one for an existing person's account;
-- whoever follows it and signs in with a provider has that identity linked to the account. Only the
-- code's hash is kept. At most one per account: issuing again replaces it.
CREATE TABLE IF NOT EXISTS SignInLink (
  hash TEXT PRIMARY KEY,
  login TEXT NOT NULL,
  loginLc TEXT NOT NULL UNIQUE,
  createdBy TEXT NOT NULL,
  createdAt INTEGER NOT NULL,
  expiresAt INTEGER NOT NULL
);

-- A batch's preconditions (src/d1.ts `refuse`): inserting a reason fails its named
-- CHECK, which rolls the whole batch back and names why. Nothing is ever stored here.
CREATE TABLE IF NOT EXISTS refusals (
  reason TEXT NOT NULL,
  CONSTRAINT refused_upgrading CHECK (reason != 'upgrading'),
  CONSTRAINT refused_claimed CHECK (reason != 'claimed'),
  CONSTRAINT refused_admission CHECK (reason != 'admission'),
  CONSTRAINT refused_stale CHECK (reason != 'stale')
);

-- Renames (none yet; registry-design.md "Renames and redirects"): a renamed repository's old
-- name, and an account's old login, each pointing at the id that now goes by another.
CREATE TABLE IF NOT EXISTS repo_redirects (full_name_lc TEXT PRIMARY KEY, repo_id INTEGER NOT NULL, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS repo_redirects_repo ON repo_redirects(repo_id);
CREATE TABLE IF NOT EXISTS owner_redirects (login_lc TEXT PRIMARY KEY, account_id INTEGER NOT NULL, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS owner_redirects_account ON owner_redirects(account_id);

-- An id's home database by range (registry-design.md "A later split"): one database, one range.
CREATE TABLE IF NOT EXISTS id_ranges (start INTEGER PRIMARY KEY, end INTEGER NOT NULL, db INTEGER NOT NULL);
INSERT OR IGNORE INTO id_ranges (start, end, db) VALUES (1, 1099511627776, 0);

-- The built-in org every instance has (its Account DO is made on first use: ensureAcceptanceOrg).
INSERT OR IGNORE INTO accounts (id, login_lc, login, type, created_at) VALUES (1, 'acceptance', 'acceptance', 'Organization', 0);
INSERT OR IGNORE INTO account_tenants (id, tenant) VALUES (1, 1);
INSERT OR IGNORE INTO tenants (id, kind) VALUES (1, 'org');
