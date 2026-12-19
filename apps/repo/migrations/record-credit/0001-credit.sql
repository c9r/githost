-- Who an issue or comment file's commits are credited to is whoever githost saw push them
-- (record-credit.ts), never the commit's author line. Rows indexed before kept the author line as who
-- wrote them: each is credited again here from commit_pushes, with the author line kept as `claimed`;
-- a commit githost saw no push of is no account's, its author line a claim. A commit githost rewrote
-- (a rebase) is credited to who pushed its original, through at most three rewrites and no further
-- than a push it saw, as record-credit.ts follows them. Rows already crediting their pusher are left
-- as they are. A row's account is who it names: its `name` is only for a row with none, so it's left
-- "ghost" rather than the claimed one. Bounded by the record's rows: for each, a seek of
-- commit_pushes' key, and one more for each rewrite followed.
--
-- An aspect of its own (record-credit), so it runs once on every object whatever versions of record it
-- has recorded, and reading only what every object's commit_pushes has: oid, agent_id, owner_id, origin.
UPDATE record_files SET added_by = json_object('accountId', COALESCE(o3.agent_id, o2.agent_id, o1.agent_id, c.agent_id), 'name', 'ghost',
    'ownerId', CASE WHEN o3.agent_id IS NOT NULL THEN o3.owner_id WHEN o2.agent_id IS NOT NULL THEN o2.owner_id
      WHEN o1.agent_id IS NOT NULL THEN o1.owner_id ELSE c.owner_id END,
    'claimed', json_object('name', json_extract(record_files.added_by, '$.name'), 'accountId', json_extract(record_files.added_by, '$.accountId')))
  FROM commit_pushes c
    LEFT JOIN commit_pushes o1 ON o1.oid = c.origin AND o1.agent_id IS NOT NULL
    LEFT JOIN commit_pushes o2 ON o2.oid = o1.origin AND o2.agent_id IS NOT NULL
    LEFT JOIN commit_pushes o3 ON o3.oid = o2.origin AND o3.agent_id IS NOT NULL
  WHERE c.oid = record_files.added_sha AND COALESCE(o3.agent_id, o2.agent_id, o1.agent_id, c.agent_id) IS NOT NULL
    AND json_extract(record_files.added_by, '$.claimed') IS NULL AND json_extract(record_files.added_by, '$.accountId') IS NOT COALESCE(o3.agent_id, o2.agent_id, o1.agent_id, c.agent_id);
UPDATE record_files SET added_by = json_object('accountId', NULL, 'name', 'ghost', 'claimed', json_object('name', json_extract(record_files.added_by, '$.name'), 'accountId', json_extract(record_files.added_by, '$.accountId')))
  WHERE added_by IS NOT NULL AND json_extract(record_files.added_by, '$.claimed') IS NULL
    AND NOT EXISTS (SELECT 1 FROM commit_pushes c LEFT JOIN commit_pushes o1 ON o1.oid = c.origin
      WHERE c.oid = record_files.added_sha AND COALESCE(o1.agent_id, c.agent_id) IS NOT NULL);
UPDATE record_files SET changed_by = json_object('accountId', COALESCE(o3.agent_id, o2.agent_id, o1.agent_id, c.agent_id), 'name', 'ghost',
    'ownerId', CASE WHEN o3.agent_id IS NOT NULL THEN o3.owner_id WHEN o2.agent_id IS NOT NULL THEN o2.owner_id
      WHEN o1.agent_id IS NOT NULL THEN o1.owner_id ELSE c.owner_id END,
    'claimed', json_object('name', json_extract(record_files.changed_by, '$.name'), 'accountId', json_extract(record_files.changed_by, '$.accountId')))
  FROM commit_pushes c
    LEFT JOIN commit_pushes o1 ON o1.oid = c.origin AND o1.agent_id IS NOT NULL
    LEFT JOIN commit_pushes o2 ON o2.oid = o1.origin AND o2.agent_id IS NOT NULL
    LEFT JOIN commit_pushes o3 ON o3.oid = o2.origin AND o3.agent_id IS NOT NULL
  WHERE c.oid = record_files.changed_sha AND COALESCE(o3.agent_id, o2.agent_id, o1.agent_id, c.agent_id) IS NOT NULL
    AND json_extract(record_files.changed_by, '$.claimed') IS NULL AND json_extract(record_files.changed_by, '$.accountId') IS NOT COALESCE(o3.agent_id, o2.agent_id, o1.agent_id, c.agent_id);
UPDATE record_files SET changed_by = json_object('accountId', NULL, 'name', 'ghost', 'claimed', json_object('name', json_extract(record_files.changed_by, '$.name'), 'accountId', json_extract(record_files.changed_by, '$.accountId')))
  WHERE changed_by IS NOT NULL AND json_extract(record_files.changed_by, '$.claimed') IS NULL
    AND NOT EXISTS (SELECT 1 FROM commit_pushes c LEFT JOIN commit_pushes o1 ON o1.oid = c.origin
      WHERE c.oid = record_files.changed_sha AND COALESCE(o1.agent_id, c.agent_id) IS NOT NULL);
UPDATE record_files_next SET added_by = json_object('accountId', COALESCE(o3.agent_id, o2.agent_id, o1.agent_id, c.agent_id), 'name', 'ghost',
    'ownerId', CASE WHEN o3.agent_id IS NOT NULL THEN o3.owner_id WHEN o2.agent_id IS NOT NULL THEN o2.owner_id
      WHEN o1.agent_id IS NOT NULL THEN o1.owner_id ELSE c.owner_id END,
    'claimed', json_object('name', json_extract(record_files_next.added_by, '$.name'), 'accountId', json_extract(record_files_next.added_by, '$.accountId')))
  FROM commit_pushes c
    LEFT JOIN commit_pushes o1 ON o1.oid = c.origin AND o1.agent_id IS NOT NULL
    LEFT JOIN commit_pushes o2 ON o2.oid = o1.origin AND o2.agent_id IS NOT NULL
    LEFT JOIN commit_pushes o3 ON o3.oid = o2.origin AND o3.agent_id IS NOT NULL
  WHERE c.oid = record_files_next.added_sha AND COALESCE(o3.agent_id, o2.agent_id, o1.agent_id, c.agent_id) IS NOT NULL
    AND json_extract(record_files_next.added_by, '$.claimed') IS NULL AND json_extract(record_files_next.added_by, '$.accountId') IS NOT COALESCE(o3.agent_id, o2.agent_id, o1.agent_id, c.agent_id);
UPDATE record_files_next SET added_by = json_object('accountId', NULL, 'name', 'ghost', 'claimed', json_object('name', json_extract(record_files_next.added_by, '$.name'), 'accountId', json_extract(record_files_next.added_by, '$.accountId')))
  WHERE added_by IS NOT NULL AND json_extract(record_files_next.added_by, '$.claimed') IS NULL
    AND NOT EXISTS (SELECT 1 FROM commit_pushes c LEFT JOIN commit_pushes o1 ON o1.oid = c.origin
      WHERE c.oid = record_files_next.added_sha AND COALESCE(o1.agent_id, c.agent_id) IS NOT NULL);
UPDATE record_files_next SET changed_by = json_object('accountId', COALESCE(o3.agent_id, o2.agent_id, o1.agent_id, c.agent_id), 'name', 'ghost',
    'ownerId', CASE WHEN o3.agent_id IS NOT NULL THEN o3.owner_id WHEN o2.agent_id IS NOT NULL THEN o2.owner_id
      WHEN o1.agent_id IS NOT NULL THEN o1.owner_id ELSE c.owner_id END,
    'claimed', json_object('name', json_extract(record_files_next.changed_by, '$.name'), 'accountId', json_extract(record_files_next.changed_by, '$.accountId')))
  FROM commit_pushes c
    LEFT JOIN commit_pushes o1 ON o1.oid = c.origin AND o1.agent_id IS NOT NULL
    LEFT JOIN commit_pushes o2 ON o2.oid = o1.origin AND o2.agent_id IS NOT NULL
    LEFT JOIN commit_pushes o3 ON o3.oid = o2.origin AND o3.agent_id IS NOT NULL
  WHERE c.oid = record_files_next.changed_sha AND COALESCE(o3.agent_id, o2.agent_id, o1.agent_id, c.agent_id) IS NOT NULL
    AND json_extract(record_files_next.changed_by, '$.claimed') IS NULL AND json_extract(record_files_next.changed_by, '$.accountId') IS NOT COALESCE(o3.agent_id, o2.agent_id, o1.agent_id, c.agent_id);
UPDATE record_files_next SET changed_by = json_object('accountId', NULL, 'name', 'ghost', 'claimed', json_object('name', json_extract(record_files_next.changed_by, '$.name'), 'accountId', json_extract(record_files_next.changed_by, '$.accountId')))
  WHERE changed_by IS NOT NULL AND json_extract(record_files_next.changed_by, '$.claimed') IS NULL
    AND NOT EXISTS (SELECT 1 FROM commit_pushes c LEFT JOIN commit_pushes o1 ON o1.oid = c.origin
      WHERE c.oid = record_files_next.changed_sha AND COALESCE(o1.agent_id, c.agent_id) IS NOT NULL);
UPDATE record_history SET author = json_object('accountId', COALESCE(o3.agent_id, o2.agent_id, o1.agent_id, c.agent_id), 'name', 'ghost',
    'ownerId', CASE WHEN o3.agent_id IS NOT NULL THEN o3.owner_id WHEN o2.agent_id IS NOT NULL THEN o2.owner_id
      WHEN o1.agent_id IS NOT NULL THEN o1.owner_id ELSE c.owner_id END,
    'claimed', json_object('name', json_extract(record_history.author, '$.name'), 'accountId', json_extract(record_history.author, '$.accountId')))
  FROM commit_pushes c
    LEFT JOIN commit_pushes o1 ON o1.oid = c.origin AND o1.agent_id IS NOT NULL
    LEFT JOIN commit_pushes o2 ON o2.oid = o1.origin AND o2.agent_id IS NOT NULL
    LEFT JOIN commit_pushes o3 ON o3.oid = o2.origin AND o3.agent_id IS NOT NULL
  WHERE c.oid = record_history.sha AND COALESCE(o3.agent_id, o2.agent_id, o1.agent_id, c.agent_id) IS NOT NULL
    AND json_extract(record_history.author, '$.claimed') IS NULL AND json_extract(record_history.author, '$.accountId') IS NOT COALESCE(o3.agent_id, o2.agent_id, o1.agent_id, c.agent_id);
UPDATE record_history SET author = json_object('accountId', NULL, 'name', 'ghost', 'claimed', json_object('name', json_extract(record_history.author, '$.name'), 'accountId', json_extract(record_history.author, '$.accountId')))
  WHERE author IS NOT NULL AND json_extract(record_history.author, '$.claimed') IS NULL
    AND NOT EXISTS (SELECT 1 FROM commit_pushes c LEFT JOIN commit_pushes o1 ON o1.oid = c.origin
      WHERE c.oid = record_history.sha AND COALESCE(o1.agent_id, c.agent_id) IS NOT NULL);
