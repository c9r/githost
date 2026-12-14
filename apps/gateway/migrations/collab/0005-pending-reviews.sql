-- Repo aspect "collab" v5: pending reviews (pulls/pending.ts), GitHub's draft review: a reviewer
-- gathers line comments only they can see, then submits them with a verdict as one review.
-- Kept apart from verdicts and comments, so nothing that reads those (lists, counts, threads, the
-- gate, search, the record, events) can show a draft to anyone else. Their ids are reserved in
-- verdicts' and comments' own sequences, so a review and its comments keep their ids when
-- submitted, as on GitHub. One pending review per person per pull request.
CREATE TABLE pending_reviews (
  id INTEGER PRIMARY KEY,
  pull INTEGER NOT NULL,
  by TEXT NOT NULL,
  by_kind TEXT NOT NULL,
  by_id INTEGER,
  by_owner TEXT,
  by_owner_type TEXT,
  body TEXT NOT NULL DEFAULT '',
  commit_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX pending_reviews_by ON pending_reviews(pull, by COLLATE NOCASE);
CREATE TABLE pending_comments (
  id INTEGER PRIMARY KEY,
  review INTEGER NOT NULL,
  body TEXT NOT NULL,
  path TEXT NOT NULL,
  line INTEGER,
  side TEXT NOT NULL,
  start_line INTEGER,
  start_side TEXT,
  commit_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  in_reply_to INTEGER,
  diff_hunk TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX pending_comments_review ON pending_comments(review, id);
