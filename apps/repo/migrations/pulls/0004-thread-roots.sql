-- The pulls aspect, version 4: each review comment knows its thread's root, so a thread is one
-- index range (PullsSql.selectThreads) and finding a comment's thread one key read, never a walk of
-- the reply chain. Replies may answer replies, so the existing rows are filled by walking down from
-- each root once, here.
ALTER TABLE review_comments ADD COLUMN root_id INTEGER;
WITH RECURSIVE down(id, root) AS (
  SELECT comment_id, comment_id FROM review_comments WHERE in_reply_to IS NULL
  UNION ALL
  SELECT c.comment_id, down.root FROM review_comments c JOIN down ON c.in_reply_to = down.id
)
UPDATE review_comments SET root_id = (SELECT root FROM down WHERE down.id = review_comments.comment_id);
CREATE INDEX review_comments_root ON review_comments (root_id, comment_id);
