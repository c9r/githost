-- When a person was here (visits-sql.ts), one row: when this visit started, when the one before it
-- did (null when there wasn't one), and when they last opened a page, to within SAVE_MS.
CREATE TABLE visits (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  started INTEGER NOT NULL,
  previous INTEGER,
  last INTEGER NOT NULL
);
