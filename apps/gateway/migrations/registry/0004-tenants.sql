-- Registry aspect "registry" v3: tenants (program reads.md, "Tenants: complete isolation"). A
-- tenant is a root project, an organization or a person's own account; each holds its content
-- in its own Tenant DO (src/tenant.ts, TENANT.idFromName("t<id>")). The directory says which
-- tenant every account and repository belongs to:
-- - tenants: one row per root account (its id is the tenant's id), with the kind, a location hint
--   and how many read replicas it has (0 until a measured need; step 5).
-- - account_tenants: users and organizations are their own tenant; a Bot belongs to its owner's.
-- - repo_tenants: a repository belongs to its owner's tenant.
-- Tables of their own, not columns on accounts and repos: D1's copy is made by a file that must be
-- safe to run again (migrations/d1-accounts/0003-tenants.sql), and ALTER TABLE ADD COLUMN isn't.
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
INSERT OR IGNORE INTO account_tenants (id, tenant) SELECT id, id FROM accounts WHERE type != 'Bot';
-- A Bot whose owner is gone (or never was) is a tenant of its own.
INSERT OR IGNORE INTO account_tenants (id, tenant)
  SELECT b.id, COALESCE((SELECT t.tenant FROM accounts o JOIN account_tenants t ON t.id = o.id WHERE o.login_lc = lower(b.owner)), b.id)
  FROM accounts b WHERE b.type = 'Bot';
INSERT OR IGNORE INTO tenants (id, kind)
  SELECT a.id, CASE a.type WHEN 'Organization' THEN 'org' ELSE 'person' END FROM accounts a JOIN account_tenants t ON t.id = a.id AND t.tenant = a.id;
INSERT OR IGNORE INTO repo_tenants (id, tenant)
  SELECT r.id, t.tenant FROM repos r JOIN accounts o ON o.login_lc = lower(r.owner) JOIN account_tenants t ON t.id = o.id;
-- The mirror's triggers are made after the migrations (src/mirror.ts), so these rows are queued here.
INSERT OR IGNORE INTO mirror_outbox (tbl, k) SELECT 'tenants', json_array(id) FROM tenants;
INSERT OR IGNORE INTO mirror_outbox (tbl, k) SELECT 'account_tenants', json_array(id) FROM account_tenants;
INSERT OR IGNORE INTO mirror_outbox (tbl, k) SELECT 'repo_tenants', json_array(id) FROM repo_tenants;
