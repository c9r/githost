-- What was said with an act done to an agent homed here (lib's audit_words, from the act's copy):
-- what a goal asks, the agent's first words, a reason. Beside the audit log, never in it, so they can
-- be removed alone; removing keeps who removed them and when. The timeline shows them with the act.
CREATE TABLE act_words (
  -- The act (the entry's `act`): the entries one press made share it.
  act TEXT NOT NULL,
  agent_id INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('brief', 'goal', 'why')),
  -- Null once removed.
  text TEXT,
  removed_at INTEGER,
  removed_by INTEGER,
  CHECK ((text IS NULL) = (removed_at IS NOT NULL)),
  PRIMARY KEY (act, kind)
);
