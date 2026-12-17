-- A whole cover re-headed from the stored packs (packs/cover-ops.ts reheadDeclined, the engine's
-- rehead.rs): its `packs` are the visible packs it copies, oldest first, and it holds everything they
-- do, so every advertised ref's move away is checked against it, not only a clone ref's.
ALTER TABLE pack_covers ADD COLUMN reheaded INTEGER NOT NULL DEFAULT 0;
