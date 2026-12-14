-- A comment file's id for GitHub's comment routes (/issues/comments/<id>; docs/api/record.md
-- "Numbers for issue files"): recorded the first time the index sees its path and kept while the
-- path stays, so a client's cached id names the same comment after an earlier one goes. Ids start
-- far above the database's comment ids (record.ts FILE_COMMENT_BASE), below 2^31.
CREATE TABLE file_comment_ids (id INTEGER PRIMARY KEY, path TEXT NOT NULL UNIQUE);
INSERT INTO file_comment_ids (id, path)
  SELECT 1500000000 + ROW_NUMBER() OVER (ORDER BY path), path
  FROM record_issues WHERE kind = 'comment';
