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
