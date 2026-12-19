-- At an agent's own object: the model and effort somebody chose for it, in its harness's own words
-- (lib's agent-model.ts). Null: nobody chose, so each start takes its role's file's, else its maker's,
-- else githost's default. Kept from start to start; what a session got is on its own row.
CREATE TABLE ModelChoice (
  accountId INTEGER NOT NULL PRIMARY KEY,
  model TEXT,
  effort TEXT,
  -- Who chose last, and when.
  setBy INTEGER NOT NULL,
  setAt INTEGER NOT NULL
) STRICT;
-- What each session runs on, and where each came from. Null until its start has been prepared, and
-- for a session from before this.
ALTER TABLE Session ADD COLUMN model TEXT;
ALTER TABLE Session ADD COLUMN effort TEXT;
ALTER TABLE Session ADD COLUMN modelFrom TEXT CHECK (modelFrom IN ('chosen', 'role', 'creator', 'default'));
ALTER TABLE Session ADD COLUMN effortFrom TEXT CHECK (effortFrom IN ('chosen', 'role', 'creator', 'default'));
