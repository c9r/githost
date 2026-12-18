-- Who an issue or comment file's commits are credited to is whoever githost saw push them
-- (record-credit.ts), never the commit's author line. Rows indexed before kept the author line as who
-- wrote them: each is credited again here from commit_pushes, through one rewrite to its original,
-- with the author line kept as `claimed` where it names someone else; a commit githost saw no push
-- of is no account's, its author line a claim. An author line with no account whose name is the
-- pusher's login is the pusher's. Rows already crediting their pusher are left as they are. Bounded by the record's rows, each one seek of commit_pushes' key (and its origin's).
UPDATE record_files SET added_by = json_set(record_files.added_by, '$.accountId', COALESCE(o.agent_id, c.agent_id), '$.ownerId', CASE WHEN o.agent_id IS NOT NULL THEN o.owner_id ELSE c.owner_id END)
  FROM commit_pushes c LEFT JOIN commit_pushes o ON o.oid = c.origin
  WHERE c.oid = record_files.added_sha AND COALESCE(o.agent_id, c.agent_id) IS NOT NULL
    AND json_extract(record_files.added_by, '$.claimed') IS NULL AND json_extract(record_files.added_by, '$.accountId') IS NULL
    AND lower(trim(json_extract(record_files.added_by, '$.name'))) = lower(CASE WHEN o.agent_id IS NOT NULL THEN o.login ELSE c.login END);
UPDATE record_files SET added_by = json_object('accountId', COALESCE(o.agent_id, c.agent_id),
    'name', COALESCE(CASE WHEN o.agent_id IS NOT NULL THEN o.login ELSE c.login END, json_extract(record_files.added_by, '$.name')),
    'ownerId', CASE WHEN o.agent_id IS NOT NULL THEN o.owner_id ELSE c.owner_id END, 'claimed', json_object('name', json_extract(record_files.added_by, '$.name'), 'accountId', json_extract(record_files.added_by, '$.accountId')))
  FROM commit_pushes c LEFT JOIN commit_pushes o ON o.oid = c.origin
  WHERE c.oid = record_files.added_sha AND COALESCE(o.agent_id, c.agent_id) IS NOT NULL
    AND json_extract(record_files.added_by, '$.claimed') IS NULL
    AND json_extract(record_files.added_by, '$.accountId') IS NOT COALESCE(o.agent_id, c.agent_id);
UPDATE record_files SET added_by = json_object('accountId', NULL, 'name', 'ghost', 'claimed', json_object('name', json_extract(record_files.added_by, '$.name'), 'accountId', json_extract(record_files.added_by, '$.accountId')))
  WHERE added_by IS NOT NULL AND json_extract(added_by, '$.claimed') IS NULL
    AND NOT EXISTS (SELECT 1 FROM commit_pushes c LEFT JOIN commit_pushes o ON o.oid = c.origin
      WHERE c.oid = record_files.added_sha AND COALESCE(o.agent_id, c.agent_id) IS NOT NULL);
UPDATE record_files SET changed_by = json_set(record_files.changed_by, '$.accountId', COALESCE(o.agent_id, c.agent_id), '$.ownerId', CASE WHEN o.agent_id IS NOT NULL THEN o.owner_id ELSE c.owner_id END)
  FROM commit_pushes c LEFT JOIN commit_pushes o ON o.oid = c.origin
  WHERE c.oid = record_files.changed_sha AND COALESCE(o.agent_id, c.agent_id) IS NOT NULL
    AND json_extract(record_files.changed_by, '$.claimed') IS NULL AND json_extract(record_files.changed_by, '$.accountId') IS NULL
    AND lower(trim(json_extract(record_files.changed_by, '$.name'))) = lower(CASE WHEN o.agent_id IS NOT NULL THEN o.login ELSE c.login END);
UPDATE record_files SET changed_by = json_object('accountId', COALESCE(o.agent_id, c.agent_id),
    'name', COALESCE(CASE WHEN o.agent_id IS NOT NULL THEN o.login ELSE c.login END, json_extract(record_files.changed_by, '$.name')),
    'ownerId', CASE WHEN o.agent_id IS NOT NULL THEN o.owner_id ELSE c.owner_id END, 'claimed', json_object('name', json_extract(record_files.changed_by, '$.name'), 'accountId', json_extract(record_files.changed_by, '$.accountId')))
  FROM commit_pushes c LEFT JOIN commit_pushes o ON o.oid = c.origin
  WHERE c.oid = record_files.changed_sha AND COALESCE(o.agent_id, c.agent_id) IS NOT NULL
    AND json_extract(record_files.changed_by, '$.claimed') IS NULL
    AND json_extract(record_files.changed_by, '$.accountId') IS NOT COALESCE(o.agent_id, c.agent_id);
UPDATE record_files SET changed_by = json_object('accountId', NULL, 'name', 'ghost', 'claimed', json_object('name', json_extract(record_files.changed_by, '$.name'), 'accountId', json_extract(record_files.changed_by, '$.accountId')))
  WHERE changed_by IS NOT NULL AND json_extract(changed_by, '$.claimed') IS NULL
    AND NOT EXISTS (SELECT 1 FROM commit_pushes c LEFT JOIN commit_pushes o ON o.oid = c.origin
      WHERE c.oid = record_files.changed_sha AND COALESCE(o.agent_id, c.agent_id) IS NOT NULL);
UPDATE record_files_next SET added_by = json_set(record_files_next.added_by, '$.accountId', COALESCE(o.agent_id, c.agent_id), '$.ownerId', CASE WHEN o.agent_id IS NOT NULL THEN o.owner_id ELSE c.owner_id END)
  FROM commit_pushes c LEFT JOIN commit_pushes o ON o.oid = c.origin
  WHERE c.oid = record_files_next.added_sha AND COALESCE(o.agent_id, c.agent_id) IS NOT NULL
    AND json_extract(record_files_next.added_by, '$.claimed') IS NULL AND json_extract(record_files_next.added_by, '$.accountId') IS NULL
    AND lower(trim(json_extract(record_files_next.added_by, '$.name'))) = lower(CASE WHEN o.agent_id IS NOT NULL THEN o.login ELSE c.login END);
UPDATE record_files_next SET added_by = json_object('accountId', COALESCE(o.agent_id, c.agent_id),
    'name', COALESCE(CASE WHEN o.agent_id IS NOT NULL THEN o.login ELSE c.login END, json_extract(record_files_next.added_by, '$.name')),
    'ownerId', CASE WHEN o.agent_id IS NOT NULL THEN o.owner_id ELSE c.owner_id END, 'claimed', json_object('name', json_extract(record_files_next.added_by, '$.name'), 'accountId', json_extract(record_files_next.added_by, '$.accountId')))
  FROM commit_pushes c LEFT JOIN commit_pushes o ON o.oid = c.origin
  WHERE c.oid = record_files_next.added_sha AND COALESCE(o.agent_id, c.agent_id) IS NOT NULL
    AND json_extract(record_files_next.added_by, '$.claimed') IS NULL
    AND json_extract(record_files_next.added_by, '$.accountId') IS NOT COALESCE(o.agent_id, c.agent_id);
UPDATE record_files_next SET added_by = json_object('accountId', NULL, 'name', 'ghost', 'claimed', json_object('name', json_extract(record_files_next.added_by, '$.name'), 'accountId', json_extract(record_files_next.added_by, '$.accountId')))
  WHERE added_by IS NOT NULL AND json_extract(added_by, '$.claimed') IS NULL
    AND NOT EXISTS (SELECT 1 FROM commit_pushes c LEFT JOIN commit_pushes o ON o.oid = c.origin
      WHERE c.oid = record_files_next.added_sha AND COALESCE(o.agent_id, c.agent_id) IS NOT NULL);
UPDATE record_files_next SET changed_by = json_set(record_files_next.changed_by, '$.accountId', COALESCE(o.agent_id, c.agent_id), '$.ownerId', CASE WHEN o.agent_id IS NOT NULL THEN o.owner_id ELSE c.owner_id END)
  FROM commit_pushes c LEFT JOIN commit_pushes o ON o.oid = c.origin
  WHERE c.oid = record_files_next.changed_sha AND COALESCE(o.agent_id, c.agent_id) IS NOT NULL
    AND json_extract(record_files_next.changed_by, '$.claimed') IS NULL AND json_extract(record_files_next.changed_by, '$.accountId') IS NULL
    AND lower(trim(json_extract(record_files_next.changed_by, '$.name'))) = lower(CASE WHEN o.agent_id IS NOT NULL THEN o.login ELSE c.login END);
UPDATE record_files_next SET changed_by = json_object('accountId', COALESCE(o.agent_id, c.agent_id),
    'name', COALESCE(CASE WHEN o.agent_id IS NOT NULL THEN o.login ELSE c.login END, json_extract(record_files_next.changed_by, '$.name')),
    'ownerId', CASE WHEN o.agent_id IS NOT NULL THEN o.owner_id ELSE c.owner_id END, 'claimed', json_object('name', json_extract(record_files_next.changed_by, '$.name'), 'accountId', json_extract(record_files_next.changed_by, '$.accountId')))
  FROM commit_pushes c LEFT JOIN commit_pushes o ON o.oid = c.origin
  WHERE c.oid = record_files_next.changed_sha AND COALESCE(o.agent_id, c.agent_id) IS NOT NULL
    AND json_extract(record_files_next.changed_by, '$.claimed') IS NULL
    AND json_extract(record_files_next.changed_by, '$.accountId') IS NOT COALESCE(o.agent_id, c.agent_id);
UPDATE record_files_next SET changed_by = json_object('accountId', NULL, 'name', 'ghost', 'claimed', json_object('name', json_extract(record_files_next.changed_by, '$.name'), 'accountId', json_extract(record_files_next.changed_by, '$.accountId')))
  WHERE changed_by IS NOT NULL AND json_extract(changed_by, '$.claimed') IS NULL
    AND NOT EXISTS (SELECT 1 FROM commit_pushes c LEFT JOIN commit_pushes o ON o.oid = c.origin
      WHERE c.oid = record_files_next.changed_sha AND COALESCE(o.agent_id, c.agent_id) IS NOT NULL);
UPDATE record_history SET author = json_set(record_history.author, '$.accountId', COALESCE(o.agent_id, c.agent_id), '$.ownerId', CASE WHEN o.agent_id IS NOT NULL THEN o.owner_id ELSE c.owner_id END)
  FROM commit_pushes c LEFT JOIN commit_pushes o ON o.oid = c.origin
  WHERE c.oid = record_history.sha AND COALESCE(o.agent_id, c.agent_id) IS NOT NULL
    AND json_extract(record_history.author, '$.claimed') IS NULL AND json_extract(record_history.author, '$.accountId') IS NULL
    AND lower(trim(json_extract(record_history.author, '$.name'))) = lower(CASE WHEN o.agent_id IS NOT NULL THEN o.login ELSE c.login END);
UPDATE record_history SET author = json_object('accountId', COALESCE(o.agent_id, c.agent_id),
    'name', COALESCE(CASE WHEN o.agent_id IS NOT NULL THEN o.login ELSE c.login END, json_extract(record_history.author, '$.name')),
    'ownerId', CASE WHEN o.agent_id IS NOT NULL THEN o.owner_id ELSE c.owner_id END, 'claimed', json_object('name', json_extract(record_history.author, '$.name'), 'accountId', json_extract(record_history.author, '$.accountId')))
  FROM commit_pushes c LEFT JOIN commit_pushes o ON o.oid = c.origin
  WHERE c.oid = record_history.sha AND COALESCE(o.agent_id, c.agent_id) IS NOT NULL
    AND json_extract(record_history.author, '$.claimed') IS NULL
    AND json_extract(record_history.author, '$.accountId') IS NOT COALESCE(o.agent_id, c.agent_id);
UPDATE record_history SET author = json_object('accountId', NULL, 'name', 'ghost', 'claimed', json_object('name', json_extract(record_history.author, '$.name'), 'accountId', json_extract(record_history.author, '$.accountId')))
  WHERE author IS NOT NULL AND json_extract(author, '$.claimed') IS NULL
    AND NOT EXISTS (SELECT 1 FROM commit_pushes c LEFT JOIN commit_pushes o ON o.oid = c.origin
      WHERE c.oid = record_history.sha AND COALESCE(o.agent_id, c.agent_id) IS NOT NULL);
