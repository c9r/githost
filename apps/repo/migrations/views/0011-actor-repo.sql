-- When an agent last acted in one repository: one seek of this index for each agent a page counts
-- as working there (the status aspect's GET /statuses/latest?repoId=).
CREATE INDEX actor_feed_repo ON actor_feed (account_id, repo_id, at);
