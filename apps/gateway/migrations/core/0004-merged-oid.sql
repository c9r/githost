-- Repo aspect "core" v4: GET …/commits/:sha/pulls looks pull requests up by the commit they landed
-- as (pulls/store.ts commitPulls). Open pull requests by head use collab's reviews_head.
CREATE INDEX IF NOT EXISTS reviews_merged_oid ON reviews(merged_oid) WHERE merged_oid IS NOT NULL;
