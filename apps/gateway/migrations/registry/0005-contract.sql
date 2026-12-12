-- v0.3.0 contracts (program reads.md "Tenants", step 4; v0.2.0 is the required stop before it).
-- 4b: the directory's copy of direct grants is no longer read (GET /api/agents asks tenants) or
-- written. Its keys still waiting for D1 go too; REGISTRY_MIRROR keeps the table's slot, retired.
DELETE FROM mirror_outbox WHERE tbl = 'grants';
DROP TABLE IF EXISTS grants;
DROP TABLE IF EXISTS grant_seq;
-- Search facts: only public repositories' facts are mirrored to DB_ACCOUNTS. repo_vis is each
-- repository's latest visibility from its publicized/privatized events, by event seq (so a late
-- event never undoes a newer one); a private repository has no repo_facts row. The rows already
-- here for private repositories are forgotten as their tenants page through them
-- (Tenant.forgetPrivate, Registry.forgetFacts).
CREATE TABLE IF NOT EXISTS repo_vis (id INTEGER PRIMARY KEY, seq INTEGER NOT NULL, public INTEGER NOT NULL);
