-- An agent's statuses that were assuming something about an issue: the last of them, for an agent
-- whose newest status on that issue no longer says what it assumed, is one seek. A removed one's
-- words are gone, so it leaves the index.
CREATE INDEX status_assuming ON status (agent_id, issue_repo_id, issue_number, issue_path, seq)
  WHERE issue_repo_id IS NOT NULL AND assuming <> '[]';
