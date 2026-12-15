-- An entry's dates, for search's created:, closed: and merged: and for what a result shows. An
-- entry held before now takes its last update as its creation until its next upsert.
ALTER TABLE reviews ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE reviews ADD COLUMN closed_at INTEGER;
ALTER TABLE reviews ADD COLUMN merged_at INTEGER;
UPDATE reviews SET created_at = updated_at;

-- A pull's merge queue entry, while it has one. Its place is the entries of its repository's base
-- ahead of it by seq, counted at read (at most the Repo's 100 a queue), so one leaving changes no
-- other row. Replaced at each upsert, and gone when the upsert has none.
CREATE TABLE review_queue (
  repo_id INTEGER NOT NULL,
  number INTEGER NOT NULL,
  base TEXT NOT NULL,
  seq INTEGER NOT NULL,
  state TEXT NOT NULL,
  enqueued_at INTEGER NOT NULL,
  PRIMARY KEY (repo_id, number)
) WITHOUT ROWID;
CREATE INDEX review_queue_place ON review_queue (repo_id, base, seq);
