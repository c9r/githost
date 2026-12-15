-- The reviews aspect: what a review list shows beyond the title and state, as the Repo held it at
-- the entry's last event (comments, and a pull request's own state as JSON), and an index for a
-- list of only issues or only pull requests.
ALTER TABLE reviews ADD COLUMN comments INTEGER NOT NULL DEFAULT 0;
ALTER TABLE reviews ADD COLUMN pull TEXT;
CREATE INDEX reviews_kind_updated ON reviews (kind, updated_at);
