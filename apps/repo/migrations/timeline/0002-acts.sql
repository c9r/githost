-- What was done to an agent homed here: made (with its brief), a goal set (with its words), started,
-- stopped (by whom, or by its budget), funded, retired, renewed, reassigned. auth keeps the record
-- (its AgentAct, in the agent's Account) and sends each act here once it's done, by its id: so
-- receiving one again changes nothing, and nothing here is ever changed.
CREATE TABLE timeline_act (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  act_id TEXT NOT NULL UNIQUE,
  account_id INTEGER NOT NULL,
  at INTEGER NOT NULL,
  what TEXT NOT NULL,
  -- Who did it, as auth had them: {id, login, rank}; null for nobody (a budget spent, a date).
  by_json TEXT,
  session TEXT,
  -- The brief, the goal, or why.
  words TEXT,
  amount REAL,
  -- The act it followed from (a revoke above it), when it did.
  cause TEXT,
  -- For a reassign: {from, to}, the old and new creator's ids.
  creators_json TEXT
);
CREATE INDEX timeline_act_at ON timeline_act (account_id, at, seq);
