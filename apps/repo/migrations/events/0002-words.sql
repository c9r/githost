-- The log keeps no one's words (events/words.ts): not a comment's opening ones, not the text an edit
-- replaced, not a decision's notes. Those written before this go.
UPDATE repo_events SET payload = json_remove(payload, '$.excerpt')
  WHERE type IN ('issues.comment_created', 'pulls.review_comment_created', 'pulls.review_submitted');
UPDATE repo_events SET payload = json_remove(payload, '$.changes.body.from')
  WHERE type IN ('issues.edited', 'pulls.edited', 'issues.comment_edited',
    'pulls.review_comment_edited', 'pulls.review_edited');
UPDATE repo_events SET payload = json_remove(payload, '$.note', '$.chain') WHERE type LIKE 'decisions.%';
