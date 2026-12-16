-- An answer to an agent's ask whose value looked like another service's key than where it goes, sent on by a
-- person who said they were sure: the service it looked like, said in the key's "saved" audit entry, since it's
-- the one time a person sent a key on despite a warning. Null for every other save. Only the save says it: a
-- change after is a new choice.
ALTER TABLE keys_saved ADD COLUMN sent_despite TEXT;

DROP TRIGGER audit_keys_saved_ai;
CREATE TRIGGER audit_keys_saved_ai AFTER INSERT ON keys_saved BEGIN
  INSERT INTO audit_entry SELECT 'key', NULL, NULL, 'key', scope || '.' || new.number, NULL,
    json_patch(
      json_object('version', new.version, 'savedBy', new.saved_by, 'savedAt', new.saved_at,
        'where', json(new.place)),
      iif(new.sent_despite IS NULL, '{}', json_object('sentDespite', new.sent_despite))) FROM keys_home;
  INSERT INTO audit_name SELECT 'key', scope || '.' || new.number, new.name, new.saved_at FROM keys_home;
END;
