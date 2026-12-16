-- The audit log's entries for what this object decides about who can reach the repository
-- (@githost/lib/audit): whether it's public, whose it is, and whether it's there at all. A change made
-- with no act in force (audit/audit-acts.ts) fails.
CREATE TRIGGER audit_repo_visibility AFTER UPDATE OF visibility ON repo
WHEN old.visibility IS NOT new.visibility BEGIN
  INSERT INTO audit_entry VALUES ('visibility', NULL, NULL, 'repository', new.repo_id,
    json_object('visibility', old.visibility), json_object('visibility', new.visibility));
END;
CREATE TRIGGER audit_repo_owner AFTER UPDATE OF owner_id ON repo
WHEN old.owner_id IS NOT new.owner_id BEGIN
  INSERT INTO audit_entry VALUES ('owner', NULL, NULL, 'repository', new.repo_id,
    json_object('ownerId', old.owner_id), json_object('ownerId', new.owner_id));
END;
CREATE TRIGGER audit_repo_state AFTER UPDATE OF state ON repo
WHEN old.state IS NOT new.state BEGIN
  INSERT INTO audit_entry VALUES ('repository', NULL, NULL, 'repository', new.repo_id,
    json_object('state', old.state), json_object('state', new.state));
END;

-- The act each saga finishes, which goes with what it does elsewhere (JSON, an Audit.Cause).
ALTER TABLE repo_deletion ADD COLUMN cause TEXT;
ALTER TABLE repo_transfer ADD COLUMN cause TEXT;

-- What stands already, said once, by nobody; a new repository, or one being restored, has no row yet.
-- Its owner's Tenant gets these copies with the next change's.
INSERT OR IGNORE INTO audit_act (id, head, homes) SELECT 1, json_object('v', 1, 'act', lower(hex(randomblob(16))),
  'at', CAST(unixepoch('subsec') * 1000 AS INTEGER), 'by', NULL, 'admin', json('false'),
  'through', NULL, 'from', json_object('act', NULL, 'why', 'already-there')), json_array(tenant_id) FROM repo;
INSERT INTO audit_entry SELECT 'visibility', NULL, NULL, 'repository', repo_id, NULL,
  json_object('visibility', visibility) FROM repo;
INSERT INTO audit_entry SELECT 'owner', NULL, NULL, 'repository', repo_id, NULL,
  json_object('ownerId', owner_id) FROM repo;
DELETE FROM audit_act WHERE json_extract(head, '$.from.why') = 'already-there';
