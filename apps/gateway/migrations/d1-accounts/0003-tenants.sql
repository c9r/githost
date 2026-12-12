-- DB_ACCOUNTS v3: the directory's tenants (migrations/registry/0003-tenants.sql), mirrored by
-- the Registry: which tenant every account and repository belongs to, and the tenant table.
CREATE TABLE IF NOT EXISTS tenants (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL,
  hint TEXT,
  replicas INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS account_tenants (
  id INTEGER PRIMARY KEY,
  tenant INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS repo_tenants (
  id INTEGER PRIMARY KEY,
  tenant INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS repo_tenants_tenant ON repo_tenants(tenant);
