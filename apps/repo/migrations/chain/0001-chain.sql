-- The chain aspect (who's asking, design/inbox.md): the agent's upward chain as its Account last
-- said it: its owner (the person) and the agents above it, nearest first. One row, newest version
-- wins. A person's Inbox holds none, and its lines carry no relation.
CREATE TABLE chain (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  owner INTEGER NOT NULL,
  chain TEXT NOT NULL,
  version INTEGER NOT NULL
);
