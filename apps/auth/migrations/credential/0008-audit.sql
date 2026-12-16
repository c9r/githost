-- The audit log's entries for personal tokens (@githost/lib/audit): who made one for this account,
-- with everything it may reach, and who revoked it. A token is named by its id, never its value or
-- its name (free text). Sessions aren't tokens here: a sign-in is recorded on its own. A token
-- made or revoked with no act in force fails. Its last use moving writes nothing.
CREATE TRIGGER audit_token_ai AFTER INSERT ON Token WHEN new.kind = 'p' BEGIN
  INSERT INTO audit_entry SELECT 'token', 'account', new.accountId, 'account', new.accountId, NULL,
    json_object('token', new.tokenId, 'full', json(CASE new.full WHEN 1 THEN 'true' ELSE 'false' END),
      'permissions', json(new.permissions), 'repositories', json(new.repositories),
      'refs', json(new.refs), 'paths', json(new.paths), 'expiresAt', new.expiresAt,
      'madeBy', new.madeBy, 'agentsOrg', new.agentsOrg);
END;
CREATE TRIGGER audit_token_revoked AFTER UPDATE OF revokedAt ON Token
  WHEN new.kind = 'p' AND old.revokedAt IS NULL AND new.revokedAt IS NOT NULL BEGIN
  INSERT INTO audit_entry SELECT 'token', 'account', new.accountId, 'account', new.accountId,
    json_object('token', old.tokenId, 'full', json(CASE old.full WHEN 1 THEN 'true' ELSE 'false' END),
      'permissions', json(old.permissions), 'repositories', json(old.repositories),
      'refs', json(old.refs), 'paths', json(old.paths), 'expiresAt', old.expiresAt,
      'madeBy', old.madeBy, 'agentsOrg', old.agentsOrg),
    NULL;
END;

-- The live tokens that stand already, said once, by nobody.
INSERT OR IGNORE INTO audit_act (id, head, homes) SELECT 1, json_object('v', 1, 'act', lower(hex(randomblob(16))),
  'at', CAST(unixepoch('subsec') * 1000 AS INTEGER), 'by', NULL, 'admin', json('false'),
  'through', NULL, 'from', json_object('act', NULL, 'why', 'already-there')), json_array()
  WHERE EXISTS (SELECT 1 FROM Token WHERE kind = 'p' AND revokedAt IS NULL);
INSERT INTO audit_entry SELECT 'token', 'account', accountId, 'account', accountId, NULL,
  json_object('token', tokenId, 'full', json(CASE full WHEN 1 THEN 'true' ELSE 'false' END),
    'permissions', json(permissions), 'repositories', json(repositories),
    'refs', json(refs), 'paths', json(paths), 'expiresAt', expiresAt,
    'madeBy', madeBy, 'agentsOrg', agentsOrg)
  FROM Token WHERE kind = 'p' AND revokedAt IS NULL;
DELETE FROM audit_act WHERE json_extract(head, '$.from.why') = 'already-there';
