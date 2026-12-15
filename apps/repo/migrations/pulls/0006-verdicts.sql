-- Each reviewer's standing review on a pull: their latest approval or change request, or, while
-- they have given neither, their latest comment. The review write keeps it (PullsSql.insertReview),
-- so the page reads a pull's verdicts by this index, without scanning its reviews. A dismissal
-- changes the review's own state, which the read joins.
CREATE TABLE review_verdicts (
  number INTEGER NOT NULL,
  author_id INTEGER NOT NULL,
  review_id INTEGER NOT NULL,
  PRIMARY KEY (number, author_id)
) WITHOUT ROWID;
CREATE INDEX review_verdicts_latest ON review_verdicts (number, review_id);
-- Reviews given before this: each reviewer's latest verdict (a dismissed one was a verdict), else
-- their latest comment, as the write keeps it from here.
INSERT INTO review_verdicts (number, author_id, review_id)
SELECT number, author_id,
  COALESCE(MAX(CASE WHEN state <> 'COMMENTED' THEN review_id END), MAX(review_id))
FROM reviews GROUP BY number, author_id;
