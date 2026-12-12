-- Tenant aspect "tenant" v2: a person's view across tenants (program reads.md "Tenants", "The one
-- cross-tenant flow"), fed by the source tenant into the reader's home tenant, never read across.

-- As a source: each login's home tenant (from the directory, passed in by the index consumer).
CREATE TABLE IF NOT EXISTS homes (login TEXT PRIMARY KEY, tenant INTEGER NOT NULL);
-- As a source: who from another tenant reads which repository here, and with what role. The
-- homes these rows name are fed every feed row, review and summary of the repository.
CREATE TABLE IF NOT EXISTS readers (rid INTEGER NOT NULL, login TEXT NOT NULL, home INTEGER NOT NULL, role TEXT NOT NULL, PRIMARY KEY (rid, login));
CREATE INDEX IF NOT EXISTS readers_home ON readers(rid, home);
CREATE INDEX IF NOT EXISTS readers_login ON readers(login, rid);
-- As a source: site administrators (only the built-in acceptance org's tenant gets these): they
-- administer its repositories, as can() lets them.
CREATE TABLE IF NOT EXISTS site_admins (login TEXT PRIMARY KEY, admin INTEGER NOT NULL, seq INTEGER NOT NULL);
-- As a source: pending rechecks of who reads what (kind repo|login|all|copy), paged by `after`.
CREATE TABLE IF NOT EXISTS jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, arg TEXT NOT NULL, after TEXT NOT NULL DEFAULT '', UNIQUE (kind, arg));
-- As a source: items for other tenants' DOs, delivered in bounded pages by the alarm.
CREATE TABLE IF NOT EXISTS outbox (n INTEGER PRIMARY KEY AUTOINCREMENT, home INTEGER NOT NULL, item TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS outbox_home ON outbox(home, n);
-- As a home: what this tenant's people read in other tenants (role as the source computed it,
-- `at` the source's time), and those repositories' summaries.
CREATE TABLE IF NOT EXISTS views (login TEXT NOT NULL, rid INTEGER NOT NULL, tenant INTEGER NOT NULL, role TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (login, rid));
CREATE INDEX IF NOT EXISTS views_rid ON views(rid);
CREATE INDEX IF NOT EXISTS views_tenant ON views(login, tenant);
CREATE TABLE IF NOT EXISTS view_repos (
  rid INTEGER PRIMARY KEY,
  tenant INTEGER NOT NULL,
  repo TEXT NOT NULL,
  visibility TEXT NOT NULL DEFAULT 'private',
  created_at INTEGER,
  head TEXT,
  refs INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER,
  last_push TEXT,
  open_reviews INTEGER NOT NULL DEFAULT 0,
  state_v INTEGER NOT NULL DEFAULT 0
);
-- As a home: direct removals (a member or collaborator removed, in that request): a view the
-- source computed before `at` doesn't come back. rid 0: the whole tenant. Kept 10 minutes.
CREATE TABLE IF NOT EXISTS hides (login TEXT NOT NULL, tenant INTEGER NOT NULL, rid INTEGER NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (login, tenant, rid));
CREATE INDEX IF NOT EXISTS feed_rid ON feed(rid, seq);
CREATE INDEX IF NOT EXISTS review_index_rid ON review_index(rid);
