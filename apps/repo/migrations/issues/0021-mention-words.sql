-- A cross-reference names the comment that made it, and its sentence is read from there as it stands
-- (IssuesSql.selectSource). It kept a copy, which went on saying what had been edited out or deleted.
-- One whose source is here (sourceTitle is another repository's) and whose body doesn't name this
-- issue came from a comment: the first that does.
UPDATE issue_events SET data = json_set(data, '$.sourceComment', (
    SELECT MIN(c.comment_id) FROM issue_comments c
    WHERE c.number = json_extract(issue_events.data, '$.sourceNumber') AND c.deleted_at IS NULL
      AND c.body || ' ' GLOB '*#' || issue_events.number || '[^0-9]*'))
  WHERE event = 'cross-referenced'
    AND json_extract(data, '$.sourceSentence') IS NOT NULL
    AND json_extract(data, '$.sourceTitle') IS NULL
    AND NOT EXISTS (SELECT 1 FROM issues i
      WHERE i.number = json_extract(issue_events.data, '$.sourceNumber')
        AND i.body || ' ' GLOB '*#' || issue_events.number || '[^0-9]*');
UPDATE issue_events SET data = json_remove(data, '$.sourceSentence')
  WHERE event = 'cross-referenced';
