-- What the owner's agents spent, by quarter hour, over each subtree (MECHANISMS.md "Home", read 2).
--
-- Each listing row keeps the last running total of the agent's own spending it heard (account/spend's
-- own), and what it has heard since that a step hasn't yet added up. That total starts at zero when
-- auth begins keeping it, so nothing spent before shows as spent today.
ALTER TABLE agent_listing ADD COLUMN spend_own INTEGER;
ALTER TABLE agent_listing ADD COLUMN spend_pending INTEGER NOT NULL DEFAULT 0;
CREATE INDEX agent_listing_spend_pending ON agent_listing (account_id) WHERE spend_pending > 0;

-- One row per agent per UTC day: what it and everyone below it spent in each quarter hour of the day,
-- micro-dollars, as a JSON array of 96. account_id 0 is the owner's whole team, and its row keeps the
-- day's leads: the agents made by a person that spent most, and those made by one of these, as JSON
-- [[id, total], ...] for each (null on any other row). Kept there, no index moves as they spend.
CREATE TABLE agent_spend (
  account_id INTEGER NOT NULL,
  day INTEGER NOT NULL,
  quarters TEXT NOT NULL,
  total INTEGER NOT NULL,
  leads TEXT,
  PRIMARY KEY (account_id, day)
) STRICT, WITHOUT ROWID;
CREATE INDEX agent_spend_day ON agent_spend (day);

-- The owner's team: what's left of the budgets its agents hold, how many have a budget, how many at
-- the top have none, and when counting began.
CREATE TABLE agent_spend_total (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  left INTEGER NOT NULL DEFAULT 0,
  limited INTEGER NOT NULL DEFAULT 0,
  unlimited INTEGER NOT NULL DEFAULT 0,
  since INTEGER
) STRICT;
-- As the rows stand now (SpendSql.moneyOf): one scan. A path of an owner and an agent, 16 digits each,
-- is an agent made by a person.
INSERT INTO agent_spend_total (id, left, limited, unlimited)
  SELECT 1,
    coalesce(sum(CASE WHEN budget IS NULL THEN 0 ELSE max(budget - spent - coalesce(allotted, 0), 0) END), 0),
    coalesce(sum(budget IS NOT NULL), 0),
    coalesce(sum(budget IS NULL AND length(path) = 32), 0)
  FROM agent_listing WHERE spent IS NOT NULL;
