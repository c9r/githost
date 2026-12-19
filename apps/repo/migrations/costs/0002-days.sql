-- What the agents a rule here started spent each day (UTC), so "Starts agents here" can say what each
-- hook's agents spent this week. A row for each `costs` row of a rule and day it grew: how much the sum
-- grew by that day, so a retry or a late message, which grows nothing, adds nothing. Days older than a
-- week go as that rule's next is written.
CREATE TABLE cost_days (
  subject TEXT NOT NULL,
  agent_id INTEGER NOT NULL,
  budget_id INTEGER NOT NULL,
  -- Days since 1970 by this repository's clock, when it was told.
  day INTEGER NOT NULL,
  micro_usd INTEGER NOT NULL CHECK (micro_usd >= 0),
  PRIMARY KEY (subject, agent_id, budget_id, day)
) WITHOUT ROWID;
