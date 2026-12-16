-- 1: addressed to someone who can't read its repository yet, and asked about again at `due`.
ALTER TABLE slots ADD COLUMN held INTEGER NOT NULL DEFAULT 0;
CREATE INDEX slots_held ON slots (repo_id) WHERE held = 1;
