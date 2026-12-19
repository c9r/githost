-- Each organization's owners, a copy of its Tenant's member rows, so which organizations nobody can
-- run is one query: those whose owners' accounts are all revoked. The Tenant writes them (src/org-owners.ts)
-- and stays the authority on who owns what.
CREATE TABLE org_owners (
  account_id INTEGER NOT NULL,
  org_id INTEGER NOT NULL,
  PRIMARY KEY (account_id, org_id)
) WITHOUT ROWID;
CREATE INDEX org_owners_org ON org_owners (org_id, account_id);

-- When each organization's owners were last told, by its Tenant's clock. NULL: not yet, so what's
-- said of it would be a guess; the partial index keeps those few, and none once all have told. The
-- built-in organization (1) is the instance's own, with nobody to run it, so it isn't asked after.
CREATE TABLE org_owners_told (org_id INTEGER PRIMARY KEY, at INTEGER);
CREATE INDEX org_owners_untold ON org_owners_told (org_id) WHERE at IS NULL;
INSERT INTO org_owners_told (org_id) SELECT id FROM accounts WHERE type = 'Organization' AND id != 1;
-- An organization made at an id whose row is still here (its account deleted and made again) starts
-- untold too, rather than failing the insert.
CREATE TRIGGER accounts_org_untold AFTER INSERT ON accounts WHEN new.type = 'Organization' BEGIN INSERT OR REPLACE INTO org_owners_told (org_id, at) VALUES (new.id, NULL); END;
