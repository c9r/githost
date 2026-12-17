-- A review's own line comments, in order (GET /pulls/:n/reviews/:id/comments).
CREATE INDEX review_comments_review ON review_comments (review_id, comment_id) WHERE review_id IS NOT NULL;
