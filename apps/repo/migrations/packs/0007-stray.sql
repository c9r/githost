-- A pack may hold commits no ref reaches: a push stores one pack for all its refs, so when some are
-- refused, their commits are listed with the rest. `stray` names those tips (comma-separated oids,
-- or `unknown`), null when there are none. A fetch never streams such a pack: the engine builds what
-- the wants reach. It clears as refs reach the tips, or when reclaim finds or leaves nothing
-- unreachable in the pack.
ALTER TABLE packs ADD COLUMN stray TEXT;
