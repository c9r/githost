-- The audit log's entries for a repository's keys (@githost/lib/audit): written by these triggers, so no
-- key is saved, moved or removed, and no use given or taken away, without one. A change with no act in
-- force (AuditSql.act) fails.
--
-- An entry says where the key may go, which version it's at and who pasted it when, so pasting another
-- key under the same name shows. Never its box, nor what it's for, which is a person's own words.

-- The first part of its keys' ids (`r12`), for an entry to name a key by the id it has everywhere.
ALTER TABLE keys_home ADD COLUMN scope TEXT NOT NULL DEFAULT '';

CREATE TRIGGER audit_keys_saved_ai AFTER INSERT ON keys_saved BEGIN
  INSERT INTO audit_entry SELECT 'key', NULL, NULL, 'key', scope || '.' || new.number, NULL,
    json_object('version', new.version, 'savedBy', new.saved_by, 'savedAt', new.saved_at,
      'where', json(new.place)) FROM keys_home;
  INSERT INTO audit_name SELECT 'key', scope || '.' || new.number, new.name, new.saved_at FROM keys_home;
END;
CREATE TRIGGER audit_keys_saved_au AFTER UPDATE ON keys_saved
WHEN old.box IS NOT new.box OR old.place IS NOT new.place BEGIN
  INSERT INTO audit_entry SELECT 'key', NULL, NULL, 'key', scope || '.' || new.number,
    json_object('version', old.version, 'savedBy', old.saved_by, 'savedAt', old.saved_at,
      'where', json(old.place)),
    json_object('version', new.version, 'savedBy', new.saved_by, 'savedAt', new.saved_at,
      'where', json(new.place)) FROM keys_home;
END;
CREATE TRIGGER audit_keys_saved_ad AFTER DELETE ON keys_saved BEGIN
  INSERT INTO audit_entry SELECT 'key', NULL, NULL, 'key', scope || '.' || old.number,
    json_object('version', old.version, 'savedBy', old.saved_by, 'savedAt', old.saved_at,
      'where', json(old.place)), NULL FROM keys_home;
END;

-- When it was given is part of what stands: a use given again after the agent was revoked works again,
-- though nothing else in it differs.
CREATE TRIGGER audit_keys_users_ai AFTER INSERT ON keys_users BEGIN
  INSERT INTO audit_entry SELECT 'key-use', 'account', new.agent_id, 'key', scope || '.' || new.number, NULL,
    json_object('from', nullif(new.from_id, 0), 'givenBy', new.given_by, 'givenAt', new.given_at,
      'until', new.until, 'mayPassOn', json(iif(new.may_pass_on, 'true', 'false'))) FROM keys_home;
END;
CREATE TRIGGER audit_keys_users_au AFTER UPDATE ON keys_users BEGIN
  INSERT INTO audit_entry SELECT 'key-use', 'account', new.agent_id, 'key', scope || '.' || new.number,
    json_object('from', nullif(old.from_id, 0), 'givenBy', old.given_by, 'givenAt', old.given_at,
      'until', old.until, 'mayPassOn', json(iif(old.may_pass_on, 'true', 'false'))),
    json_object('from', nullif(new.from_id, 0), 'givenBy', new.given_by, 'givenAt', new.given_at,
      'until', new.until, 'mayPassOn', json(iif(new.may_pass_on, 'true', 'false'))) FROM keys_home;
END;
CREATE TRIGGER audit_keys_users_ad AFTER DELETE ON keys_users BEGIN
  INSERT INTO audit_entry SELECT 'key-use', 'account', old.agent_id, 'key', scope || '.' || old.number,
    json_object('from', nullif(old.from_id, 0), 'givenBy', old.given_by, 'givenAt', old.given_at,
      'until', old.until, 'mayPassOn', json(iif(old.may_pass_on, 'true', 'false'))), NULL FROM keys_home;
END;
