-- An agent's activity keeps the words of what it posted on one row too (migrations/feed/0005-words.sql):
-- found by the repository and the comment or review, whichever Tenant sent it. The terms are
-- POSTED_SQL's, word for word.
CREATE INDEX actor_feed_posted ON actor_feed (account_id, repo_id, subject_kind, subject_id)
  WHERE kind IN ('issues.comment_created', 'pulls.review_comment_created', 'pulls.review_submitted');
-- Rows from before. Someone else may have edited or deleted what the agent posted, which this table
-- doesn't hold, so every excerpt kept so far goes; new ones follow their text.
UPDATE actor_feed SET payload = json_remove(payload, '$.excerpt')
  WHERE kind IN ('issues.comment_created', 'pulls.review_comment_created', 'pulls.review_submitted');
UPDATE actor_feed SET payload = json_remove(payload, '$.changes.body.from')
  WHERE kind IN ('issues.edited', 'pulls.edited', 'issues.comment_edited',
    'pulls.review_comment_edited', 'pulls.review_edited');
UPDATE actor_feed SET payload = json_remove(payload, '$.note', '$.chain') WHERE kind LIKE 'decisions.%';
