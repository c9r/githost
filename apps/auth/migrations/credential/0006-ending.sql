-- The warning before agents' tokens run out (src/credential/ending-ops.ts).
-- At an agent: when it next looks at whether its tokens are about to end, one wake at a time. An
-- earlier time takes a new generation, so the message queued for the later one does nothing.
CREATE TABLE TokenEndingWake (
  accountId INTEGER PRIMARY KEY NOT NULL,
  dueAt INTEGER NOT NULL,
  generation INTEGER NOT NULL
) STRICT;
-- At the person an agent answers to: the agents that said their last token ends at endsAt, for the
-- warning a week before ('week') and the one the day before ('day'). told: 1 once a notice counted it.
CREATE TABLE EndingAgent (
  endsAt INTEGER NOT NULL,
  warning TEXT NOT NULL,
  agentId INTEGER NOT NULL,
  login TEXT NOT NULL,
  told INTEGER NOT NULL,
  PRIMARY KEY (endsAt, warning, agentId)
) STRICT, WITHOUT ROWID;
