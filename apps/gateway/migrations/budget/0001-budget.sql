-- Account aspect "budget" v1 (src/runners/budget-sql.ts): an agent's spend (V9), in notional USD
-- as integer micro-dollars. On an agent's Account DO: its budget (NULL: none, unlimited), what its
-- sessions reported spending, what it allotted to the agents it made, and since when it's been
-- exhausted; and a ledger row at each change, with the state after it. On a person's or org's:
-- each agent's budget state in its list.
CREATE TABLE budget (
  k INTEGER PRIMARY KEY CHECK (k = 1),
  budget INTEGER,
  spent INTEGER NOT NULL DEFAULT 0,
  allotted INTEGER NOT NULL DEFAULT 0,
  -- Models priced at the dearest known because githost didn't know them (JSON list, a few).
  unpriced TEXT NOT NULL DEFAULT '[]',
  exhausted_at INTEGER
);
CREATE TABLE budget_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  -- set | spend | allot | release | fund | return | returned
  kind TEXT NOT NULL,
  amount INTEGER NOT NULL,
  -- Who acted (a login), and the other agent it concerns (a child allotted to, funded, retired).
  by TEXT,
  other TEXT,
  budget INTEGER,
  spent INTEGER NOT NULL,
  allotted INTEGER NOT NULL
);
ALTER TABLE agents ADD COLUMN budget TEXT;
