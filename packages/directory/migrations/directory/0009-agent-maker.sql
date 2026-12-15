-- Who made an owned agent: an agent, or the person its chain starts from. A display copy of its own
-- tree row, written with its name and its mark, so what's addressed to a retired agent finds its
-- nearest active ancestor in one query (standIns). Null for an agent copied before this column.
ALTER TABLE agents ADD COLUMN maker_id INTEGER;
