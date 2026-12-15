-- The refs aspect, version 10: who removed kept tips for good before they expired, and when (DELETE
-- /refs/kept, POST /refs/kept/expire). A force push loses nothing for 90 days; a removal does, so it
-- leaves a trace. Never the tip's id: what was removed is not to be pointed at. Nothing prunes it.
CREATE TABLE kept_removals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  -- The ref the tip was on, and when it was replaced; both null when every tip was asked for.
  ref TEXT,
  replaced_at INTEGER,
  -- How many were removed.
  tips INTEGER NOT NULL,
  -- Null: a site administrator's expiry.
  account_id INTEGER,
  owner_id INTEGER,
  at INTEGER NOT NULL
);
