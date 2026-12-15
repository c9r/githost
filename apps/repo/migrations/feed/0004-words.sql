-- A comment's or review's opening words are on one row, the event that posted it (events/words.ts):
-- an edit, a delete or a restore finds that row here and replaces them. The terms are POSTED_SQL's,
-- word for word, so the statements that use it read this index.
CREATE INDEX feed_events_posted ON feed_events (repo_id, subject_kind, subject_id)
  WHERE kind IN ('issues.comment_created', 'pulls.review_comment_created', 'pulls.review_submitted');
-- Rows from before: words edited or deleted since go (this feed can't know what replaced them), and
-- so do the whole text each edit kept and the notes each decision did.
UPDATE feed_events SET payload = json_set(payload, '$.excerpt', json('{"text":"","truncated":false}'))
  WHERE kind IN ('issues.comment_created', 'pulls.review_comment_created', 'pulls.review_submitted')
  AND (repo_id, subject_kind, subject_id) IN (
    SELECT repo_id, subject_kind, subject_id FROM feed_events
    WHERE kind IN ('issues.comment_edited', 'issues.comment_deleted', 'pulls.review_comment_edited',
      'pulls.review_comment_deleted', 'pulls.review_edited'));
UPDATE feed_events SET payload = json_remove(payload, '$.changes.body.from')
  WHERE kind IN ('issues.edited', 'pulls.edited', 'issues.comment_edited',
    'pulls.review_comment_edited', 'pulls.review_edited');
UPDATE feed_events SET payload = json_remove(payload, '$.note', '$.chain') WHERE kind LIKE 'decisions.%';
