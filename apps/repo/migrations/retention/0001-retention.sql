-- The retention aspect: retention/prune's mark (inbox-marks.ts), when the next prune is due and
-- which delay classes have a message pending. The rows it expires are the threads' and slots'
-- own, deleted by those aspects' functions.
CREATE TABLE retention_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  prune_at INTEGER,
  pending INTEGER NOT NULL DEFAULT 0
);
