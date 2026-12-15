-- The directory (program projects/platform/notebooks/design/directory.md): names to ids and back,
-- tenants, redirects and owned agents' id blocks. Every table has one writer: accounts' tables
-- auth's accounts-d1, repositories' tables repo's repos-d1. Nothing here is authority: access is
-- the Domains', from claims and their own rows. No BEGIN/COMMIT (D1 runs a file as one batch).

-- The storage epoch (apps/gateway's epoch.ts): 'ids', written into an empty directory only, so a
-- directory from an older epoch is refused, not upgraded in place (instances cross by restore).
CREATE TABLE instance_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
INSERT INTO instance_meta (k, v) VALUES ('storage_epoch', 'ids');

-- People and organizations (owned agents live in their owner's Account DO). Ids from
-- AUTOINCREMENT, never reused, under 2^40; owned agents' blocks start there.
CREATE TABLE accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT CHECK (id < 1099511627776),
  login TEXT NOT NULL,
  login_lc TEXT NOT NULL UNIQUE,
  type TEXT NOT NULL CHECK (type IN ('User', 'Organization')),
  created_at INTEGER NOT NULL,
  -- Display copies, fed by Account's sagas: who made it, and when it was revoked or retired.
  creator_id INTEGER,
  revoked INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0, 1)),
  retired_at INTEGER,
  -- Bumped by a rename, so a cache keyed by name can tell an old owner from a new one.
  login_v INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX accounts_creator ON accounts (creator_id) WHERE creator_id IS NOT NULL;

-- An account's old login, while it still redirects; a create at that login ends it.
CREATE TABLE owner_redirects (
  login_lc TEXT PRIMARY KEY,
  account_id INTEGER NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX owner_redirects_account ON owner_redirects (account_id);

-- Which tenant (a root account's id) each account and repository belongs to.
CREATE TABLE tenants (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('person', 'org')),
  hint TEXT,
  replicas INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE account_tenants (id INTEGER PRIMARY KEY, tenant INTEGER NOT NULL);

-- Owned agents' ids: block b holds 2^40 + b·1024 .. + 1023, taken by the owner's Account DO.
CREATE TABLE id_blocks (
  b INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id INTEGER NOT NULL
);
CREATE INDEX id_blocks_owner ON id_blocks (owner_id);

-- Repositories: by owner id and lower-cased name. pending until the Repo DO is set up, deleting
-- until it's gone; the sweep settles what a create or delete left past 5 minutes. deleted: in its
-- restore window (repo's), its name held and hidden from every read but its owner's deleted list;
-- not the sweep's, since repo's own purge ends it (releaseRepo).
CREATE TABLE repos (
  id INTEGER PRIMARY KEY AUTOINCREMENT CHECK (id < 1099511627776),
  owner_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  name_lc TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'ready', 'deleting', 'deleted')),
  at INTEGER NOT NULL
);
CREATE UNIQUE INDEX repos_owner_name ON repos (owner_id, name_lc);
CREATE INDEX repos_unsettled ON repos (state, at) WHERE state IN ('pending', 'deleting');
-- An owner's deleted repositories, newest first (deletedRepos).
CREATE INDEX repos_deleted ON repos (owner_id, at DESC, id DESC) WHERE state = 'deleted';

-- A repository's old name, while it still redirects; a create at that name ends it.
CREATE TABLE repo_redirects (
  owner_id INTEGER NOT NULL,
  name_lc TEXT NOT NULL,
  repo_id INTEGER NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (owner_id, name_lc)
);
CREATE INDEX repo_redirects_repo ON repo_redirects (repo_id);
CREATE TABLE repo_tenants (id INTEGER PRIMARY KEY, tenant INTEGER NOT NULL);
CREATE INDEX repo_tenants_tenant ON repo_tenants (tenant);

-- A batch's preconditions (src/d1.ts `refuse`): inserting a reason fails its named CHECK, which
-- rolls the whole batch back and names why. Nothing is ever stored here.
CREATE TABLE refusals (
  reason TEXT NOT NULL,
  CONSTRAINT refused_upgrading CHECK (reason != 'upgrading'),
  CONSTRAINT refused_claimed CHECK (reason != 'claimed'),
  CONSTRAINT refused_admission CHECK (reason != 'admission'),
  CONSTRAINT refused_stale CHECK (reason != 'stale')
);

-- The built-in org every instance has (acceptance's repositories' owner), its own tenant.
INSERT INTO accounts (id, login, login_lc, type, created_at) VALUES (1, 'acceptance', 'acceptance', 'Organization', 0);
INSERT INTO tenants (id, kind) VALUES (1, 'org');
INSERT INTO account_tenants (id, tenant) VALUES (1, 1);
