-- A receive remembers the packs listed when it opened (comma-separated keys): its pack is counted as
-- having duplicates when a pack listed since may share objects with it (insertPack's `known`, the
-- gateway's state.packs). Null for a receive that doesn't say: then the packs its check used.
ALTER TABLE receives ADD COLUMN listed TEXT;
