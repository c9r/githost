-- What the agent's home was last told of its spend, for its owner's listing (budget-told-ops.ts).
CREATE TABLE SpendTold (
  accountId INTEGER PRIMARY KEY,
  -- The last telling, and what it said (JSON); null: none yet.
  toldAt INTEGER,
  said TEXT,
  -- When the queued telling is due; null: none is queued.
  dueAt INTEGER
) STRICT;
