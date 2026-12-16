-- The warning before agents' tokens run out (src/credential/ending-ops.ts).
-- At an agent: when it next looks at whether its tokens are about to end, one wake at a time. An
-- earlier time takes a new generation, so the message queued for the later one does nothing.
CREATE TABLE TokenEndingWake (
  accountId INTEGER PRIMARY KEY NOT NULL,
  dueAt INTEGER NOT NULL,
  generation INTEGER NOT NULL
) STRICT;
-- At the person an agent answers to: the agents whose last token ends at endsAt, as each said a week
-- before ('week') and the day before ('day'). One row an agent, replaced by what it says next, gone
-- once its tokens last longer, and kept 90 days after they end: those are paused, and can go on.
-- told: 1 once a notice counted it. usedAt: when its tokens were last used; null: never. until: its
-- person pressed to carry it on until then, and the queue hasn't yet. refused: what its Account said
-- when it couldn't be.
CREATE TABLE EndingAgent (
  agentId INTEGER PRIMARY KEY NOT NULL,
  login TEXT NOT NULL,
  endsAt INTEGER NOT NULL,
  warning TEXT NOT NULL,
  madeAt INTEGER NOT NULL,
  usedAt INTEGER,
  told INTEGER NOT NULL,
  until INTEGER,
  refused TEXT
) STRICT;
CREATE INDEX EndingAgentByEnd ON EndingAgent (endsAt, warning, told);
CREATE INDEX EndingAgentCarried ON EndingAgent (agentId) WHERE until IS NOT NULL;
