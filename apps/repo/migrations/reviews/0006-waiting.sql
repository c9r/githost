-- Since when a pull request has waited on whoever it waits on: set when an entry's waitingOn
-- differs from the one held (waiting_key), kept otherwise, so a review list can put the longest
-- waiting first. Entries held before start from their last update.
ALTER TABLE reviews ADD COLUMN waiting_key TEXT;
ALTER TABLE reviews ADD COLUMN waiting_since INTEGER NOT NULL DEFAULT 0;
UPDATE reviews SET waiting_key = json_extract(pull, '$.waitingOn'), waiting_since = updated_at
  WHERE pull IS NOT NULL;
CREATE INDEX reviews_waiting ON reviews (waiting_since, repo_id, number) WHERE kind = 'pull' AND state = 'open';
