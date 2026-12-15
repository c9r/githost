-- How many live comments each thread has (its root and replies), kept by every write that adds,
-- deletes or restores a review comment, so a thread's reply count is read without walking it.
ALTER TABLE review_threads ADD COLUMN live_count INTEGER NOT NULL DEFAULT 0;
UPDATE review_threads SET live_count = (
  SELECT COUNT(*) FROM review_comments c
  WHERE COALESCE(c.root_id, c.comment_id) = review_threads.root_id AND c.deleted_at IS NULL
);
