-- What the session's newest answer really ran on, as its runner last said it (lib's agent-model.ts
-- RanOn, as JSON); null until a turn says. A report that says the same again tells nobody. Columns of
-- two aspects' tables, so an aspect of its own, after both.
ALTER TABLE sessions ADD COLUMN ran TEXT;
ALTER TABLE outbox ADD COLUMN ran TEXT;
