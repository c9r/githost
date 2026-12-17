-- A key restored from a backup (program#364): the key id its box was sealed under, in the repository the
-- backup was taken of, since a box opens only under the id it was bound to (lib's key-place.ts boxContext).
-- Null for every key saved here. Only a restore writes it, and only as `r<the source repository>.<number>`;
-- saving the value again seals it under this repository's own id and clears it.
ALTER TABLE keys_saved ADD COLUMN sealed_as TEXT;

-- Its "saved" entry says it was restored, and from where: the actor is the administrator who restored it.
DROP TRIGGER audit_keys_saved_ai;
CREATE TRIGGER audit_keys_saved_ai AFTER INSERT ON keys_saved BEGIN
  INSERT INTO audit_entry SELECT 'key', NULL, NULL, 'key', scope || '.' || new.number, NULL,
    json_patch(json_patch(
      json_object('version', new.version, 'savedBy', new.saved_by, 'savedAt', new.saved_at,
        'where', json(new.place)),
      iif(new.sent_despite IS NULL, '{}', json_object('sentDespite', new.sent_despite))),
      iif(new.sealed_as IS NULL, '{}', json_object('restoredFrom', new.sealed_as))) FROM keys_home;
  INSERT INTO audit_name SELECT 'key', scope || '.' || new.number, new.name, new.saved_at FROM keys_home;
END;
