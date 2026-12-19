-- RunnerQueue aspect "outbox-cut" v1, on the outbox aspect's table: a move to asleep because the session's machine
-- stopped in the middle of its turn says how (`cut`), so the agent's Account wakes it unless something holds it.
-- Null for any other move.
ALTER TABLE outbox ADD COLUMN cut TEXT;
