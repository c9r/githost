-- The chain aspect (who's asking, design/inbox.md): the agent's upward chain as its own credential
-- last said it: its owner, and who made it, up to the person it starts from, nearest first. One row,
-- newest version wins. A person's Inbox holds none, and its lines carry no relation.
CREATE TABLE chain (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  owner INTEGER NOT NULL,
  chain TEXT NOT NULL,
  version INTEGER NOT NULL
);
