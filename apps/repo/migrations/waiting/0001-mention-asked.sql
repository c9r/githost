-- The waiting aspect (src/tenant/waiting/): whom an agent mentioned on an issue or pull request in this
-- Tenant's repositories, until they next write there, it closes, or a day has passed. The plugin
-- asks at each turn's end whether the agent is waiting on someone, and this is its mentions' answer.
CREATE TABLE mention_asked (
  -- The agent that wrote the mention, and whom it mentioned.
  asker_id INTEGER NOT NULL,
  repo_id INTEGER NOT NULL,
  number INTEGER NOT NULL,
  account_id INTEGER NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (asker_id, repo_id, number, account_id)
) WITHOUT ROWID;
CREATE INDEX mention_asked_on ON mention_asked (repo_id, number, account_id);
