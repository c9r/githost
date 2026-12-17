-- One cause many moves share (a runner's report ending several sessions at once), told to auth so
-- their makers hear it as one line (program#393 journey 6); null for a move of its own.
ALTER TABLE outbox ADD COLUMN incident TEXT;
