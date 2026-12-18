-- What the agents a rule here started spent each day (UTC), so "Starts agents here" can say what each
-- hook's agents spent this week. Each POST /spend/rule adds what the agent's running total
-- grew by to that day's row, in the same transaction, so a retry or a late message,
-- which doesn't grow the total, adds nothing. Bounded: days older than RULE_DAYS go as rows are
-- written (spend-sql.ts putRule), a few at a time.
CREATE TABLE spend_rule_days (
  day INTEGER NOT NULL,
  kind TEXT NOT NULL,
  rule TEXT NOT NULL,
  agent_id INTEGER NOT NULL,
  micro_usd INTEGER NOT NULL CHECK (micro_usd >= 0),
  PRIMARY KEY (day, kind, rule, agent_id)
) WITHOUT ROWID;
