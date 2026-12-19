-- The principal's copy of the repositories it watches, so GET /user/subscriptions is one local read.
-- Each Repo writes its own (repo_subscriptions there) on its stream, in the change's transaction.
CREATE TABLE subscriptions (
  repo_id INTEGER PRIMARY KEY,
  at INTEGER NOT NULL
) WITHOUT ROWID;
