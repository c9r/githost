-- A ready rest's reach check (packs/cover-ops.ts reach): a clone ref that moves away (a deletion, a
-- forced update) no longer drops the rest at once. It's suspended (checking_seq: the last ref_log row
-- the check covers) and the engine asked whether the clone refs as they are now still reach each tip
-- that moved away. Where they all do, nothing the rest holds became unreachable, and it serves again,
-- every row up to cleared_seq checked: a branch deleted once it landed (githost/githost, 2026-12-17:
-- 9 of 11 rests dropped in 18 minutes, 110 MB each).
ALTER TABLE pack_covers ADD COLUMN cleared_seq INTEGER;
ALTER TABLE pack_covers ADD COLUMN checking_seq INTEGER;
