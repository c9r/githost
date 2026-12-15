-- RunnerQueue aspect "outbox" v1 (src/runner-queue/outbox/outbox-sql.ts): session moves on their
-- way to each agent's Account, through githost-session-moved. seq increases, so it increases per
-- session too: Account applies a move only past the last seq it applied for that session.
CREATE TABLE IF NOT EXISTS outbox (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  session TEXT NOT NULL,
  agent_id INTEGER NOT NULL,
  state TEXT NOT NULL,
  why TEXT,
  native_id TEXT,
  workdir TEXT,
  kept TEXT
);
-- The send's mark: set while an outbox/send message is queued, so a burst of moves queues one.
CREATE TABLE IF NOT EXISTS outbox_state (
  k INTEGER PRIMARY KEY CHECK (k = 1),
  send_queued INTEGER NOT NULL DEFAULT 0,
  failures INTEGER NOT NULL DEFAULT 0,
  last_error TEXT
);
