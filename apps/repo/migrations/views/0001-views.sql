-- The views aspect (org-views-design.md, fed views piece 2). At a home: the Tenants each of its
-- accounts reads (`sources`, with the role signature and epoch the merge's page cache keys on), and
-- how far each sender's items are applied. At a sender: its outbox to each home, and the cursor.
CREATE TABLE sources (
  account_id INTEGER NOT NULL,
  source_id INTEGER NOT NULL,
  -- The account's role in the source org as the latest `source` item said; null for a direct grant
  -- only (an outside collaborator).
  role TEXT CHECK (role IS NULL OR role IN ('owner', 'member')),
  -- What the source answered last (null: nothing yet, so a read asks it).
  sig TEXT,
  epoch INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (account_id, source_id)
);
CREATE TABLE views_in (
  from_tenant INTEGER PRIMARY KEY,
  applied INTEGER NOT NULL
);
CREATE TABLE views_out (
  home INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  item TEXT NOT NULL,
  PRIMARY KEY (home, seq)
);
CREATE TABLE views_cursor (
  home INTEGER PRIMARY KEY,
  last_seq INTEGER NOT NULL,
  acked INTEGER NOT NULL DEFAULT 0,
  -- When the queued views/deliver is due; null when none is queued (the at-most-one mark).
  due_at INTEGER
);
