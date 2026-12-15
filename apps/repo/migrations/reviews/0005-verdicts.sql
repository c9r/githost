-- Each reviewer's latest verdict on a pull request, keyed by (pull, reviewer), so a reader's own is
-- always found however many reviewed. A review/upsert carries the verdicts that changed most
-- recently; each keeps the revision it was given at, and the pull's entry keeps its current one,
-- so whether a verdict is current is read, never stored stale.
CREATE TABLE review_verdicts (
  repo_id INTEGER NOT NULL,
  number INTEGER NOT NULL,
  account_id INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('approved', 'changes_requested', 'dismissed')),
  revision INTEGER NOT NULL,
  PRIMARY KEY (repo_id, number, account_id)
) WITHOUT ROWID;
