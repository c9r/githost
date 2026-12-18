-- What a slot's line says, as it stood when it last settled: an acknowledgment has heard this much,
-- and not what came after it. NULL on a slot that hasn't settled since this was added.
ALTER TABLE slots ADD COLUMN said_facets TEXT;
