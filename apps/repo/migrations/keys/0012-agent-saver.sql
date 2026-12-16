-- A key an agent saved (program projects/keys/notebooks/deploy-keys.md, "Can an agent save a key?"): `saver_home`
-- is the agent's home, its owner's Tenant, which keeps its chain; null when a person saved it. Such a key is given
-- only by its saver, only to agents below it. Once the saver retires it's given by whoever was above the saver, or a
-- person who administers the repository (keys-ops.ts requireGiver).
ALTER TABLE keys_saved ADD COLUMN saver_home INTEGER;

-- The entries say an agent saved it (`saverHome`).
DROP TRIGGER audit_keys_saved_ai;
CREATE TRIGGER audit_keys_saved_ai AFTER INSERT ON keys_saved BEGIN
  INSERT INTO audit_entry SELECT 'key', NULL, NULL, 'key', scope || '.' || new.number, NULL,
    json_patch(json_patch(json_patch(
      json_object('version', new.version, 'savedBy', new.saved_by, 'savedAt', new.saved_at,
        'where', json(new.place)),
      iif(new.sent_despite IS NULL, '{}', json_object('sentDespite', new.sent_despite))),
      -- A restored key's entry says where from (0010-sealed-as.sql).
      iif(new.sealed_as IS NULL, '{}', json_object('restoredFrom', new.sealed_as))),
      iif(new.saver_home IS NULL, '{}', json_object('saverHome', new.saver_home))) FROM keys_home;
  INSERT INTO audit_name SELECT 'key', scope || '.' || new.number, new.name, new.saved_at FROM keys_home;
END;

DROP TRIGGER audit_keys_saved_au;
CREATE TRIGGER audit_keys_saved_au AFTER UPDATE ON keys_saved
WHEN old.box IS NOT new.box OR old.place IS NOT new.place OR old.saved_by IS NOT new.saved_by
  OR old.saver_home IS NOT new.saver_home BEGIN
  INSERT INTO audit_entry SELECT 'key', NULL, NULL, 'key', scope || '.' || new.number,
    json_patch(
      json_object('version', old.version, 'savedBy', old.saved_by, 'savedAt', old.saved_at,
        'where', json(old.place)),
      iif(old.saver_home IS NULL, '{}', json_object('saverHome', old.saver_home))),
    json_patch(json_patch(
      json_object('version', new.version, 'savedBy', new.saved_by, 'savedAt', new.saved_at,
        'where', json(new.place)),
      iif(new.saver_home IS NULL, '{}', json_object('saverHome', new.saver_home))),
      -- A change's own override of the known-service check: every one is said, a save's or a change's.
      iif(new.sent_despite IS NULL, '{}', json_object('sentDespite', new.sent_despite))) FROM keys_home;
END;

DROP TRIGGER audit_keys_saved_ad;
CREATE TRIGGER audit_keys_saved_ad AFTER DELETE ON keys_saved BEGIN
  INSERT INTO audit_entry SELECT 'key', NULL, NULL, 'key', scope || '.' || old.number,
    json_patch(
      json_object('version', old.version, 'savedBy', old.saved_by, 'savedAt', old.saved_at,
        'where', json(old.place)),
      iif(old.saver_home IS NULL, '{}', json_object('saverHome', old.saver_home))), NULL FROM keys_home;
END;
