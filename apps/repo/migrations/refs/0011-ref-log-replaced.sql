-- The refs aspect, version 11: which updates replaced their old tip (a deletion, or a forced update)
-- rather than building on it, so GET /log can leave out what was taken back for a reader who can't
-- write here. kept_tips can't say it: a tip leaves that table when it expires or is removed for good.
ALTER TABLE ref_log ADD COLUMN replaced INTEGER NOT NULL DEFAULT 0;
UPDATE ref_log SET replaced = 1 WHERE seq IN (SELECT seq FROM kept_tips);
-- A ref's latest replacement: one seek a ref.
CREATE INDEX ref_log_replaced ON ref_log (ref, seq) WHERE replaced = 1;
