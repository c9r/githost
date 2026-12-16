-- The audit log's entries for branch protection (@githost/lib/audit): who changed what may be merged
-- or pushed, with the whole rule before and after. A null rule is the migrated one. Its bypass teams
-- are there by id, not slug: an entry holds no names. A change made with no act in force fails.
CREATE TRIGGER audit_protection_ai AFTER INSERT ON protection BEGIN
  INSERT INTO audit_entry SELECT 'rule', NULL, NULL, 'repository', repo_id, NULL,
    json_object('pattern', new.pattern, 'rule', json(CASE WHEN new.rule IS NULL THEN NULL
      ELSE json_set(new.rule, '$.bypassTeams', json((SELECT json_group_array(json_extract(value, '$.id'))
        FROM json_each(new.rule, '$.bypassTeams')))) END))
    FROM repo;
END;
CREATE TRIGGER audit_protection_au AFTER UPDATE ON protection WHEN old.rule IS NOT new.rule BEGIN
  INSERT INTO audit_entry SELECT 'rule', NULL, NULL, 'repository', repo_id,
    json_object('pattern', old.pattern, 'rule', json(CASE WHEN old.rule IS NULL THEN NULL
      ELSE json_set(old.rule, '$.bypassTeams', json((SELECT json_group_array(json_extract(value, '$.id'))
        FROM json_each(old.rule, '$.bypassTeams')))) END)),
    json_object('pattern', new.pattern, 'rule', json(CASE WHEN new.rule IS NULL THEN NULL
      ELSE json_set(new.rule, '$.bypassTeams', json((SELECT json_group_array(json_extract(value, '$.id'))
        FROM json_each(new.rule, '$.bypassTeams')))) END))
    FROM repo;
END;
CREATE TRIGGER audit_protection_ad AFTER DELETE ON protection BEGIN
  INSERT INTO audit_entry SELECT 'rule', NULL, NULL, 'repository', repo_id,
    json_object('pattern', old.pattern, 'rule', json(CASE WHEN old.rule IS NULL THEN NULL
      ELSE json_set(old.rule, '$.bypassTeams', json((SELECT json_group_array(json_extract(value, '$.id'))
        FROM json_each(old.rule, '$.bypassTeams')))) END)), NULL
    FROM repo;
END;

-- The rules that stand already, said once, by nobody. A repository being restored has no row yet.
INSERT OR IGNORE INTO audit_act (id, head, homes) SELECT 1, json_object('v', 1, 'act', lower(hex(randomblob(16))),
  'at', CAST(unixepoch('subsec') * 1000 AS INTEGER), 'by', NULL, 'admin', json('false'),
  'through', NULL, 'from', json_object('act', NULL, 'why', 'already-there')), json_array(tenant_id) FROM repo;
INSERT INTO audit_entry SELECT 'rule', NULL, NULL, 'repository', r.repo_id, NULL,
  json_object('pattern', p.pattern, 'rule', json(CASE WHEN p.rule IS NULL THEN NULL
    ELSE json_set(p.rule, '$.bypassTeams', json((SELECT json_group_array(json_extract(value, '$.id'))
      FROM json_each(p.rule, '$.bypassTeams')))) END))
  FROM protection p, repo r;
DELETE FROM audit_act WHERE json_extract(head, '$.from.why') = 'already-there';
