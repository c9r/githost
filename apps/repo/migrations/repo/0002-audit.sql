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
