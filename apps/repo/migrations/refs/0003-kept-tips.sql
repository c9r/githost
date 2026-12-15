-- Kept tips (undo, docs/api/archived-refs.md): every tip a deletion or a non-fast-forward update
-- replaces is kept for the restore window (90 days), keyed by the ref_log row of the update that
-- replaced it. Not refs: the advertisement and every ref read never see them, with no filtering.
-- The packs' rewrite counts them as roots while they're kept (plat-pack's reclaim).
CREATE TABLE kept_tips (
  seq INTEGER PRIMARY KEY,
  ref TEXT NOT NULL,
  oid TEXT NOT NULL,
  -- An annotated tag's target commit, or null.
  peeled TEXT,
  at INTEGER NOT NULL
);
CREATE INDEX kept_tips_ref ON kept_tips (ref, seq);
CREATE INDEX kept_tips_at ON kept_tips (at);

-- When the expiry pass next has work: one row while a refs/expire-kept message is queued.
CREATE TABLE kept_expiry (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  due INTEGER NOT NULL
);

-- One ref's history, newest first (GET /log?ref=), and the latest update of a ref.
CREATE INDEX ref_log_ref ON ref_log (ref, seq);
