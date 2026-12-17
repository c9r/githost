-- The refs aspect, version 17: kept tips by the commit they're at, and by an annotated tag's target,
-- so whether an id is a kept tip (a read by id, PacksSql.selectRootsAmong) is a probe, never a read of
-- every kept tip.
CREATE INDEX kept_tips_oid ON kept_tips (oid);
CREATE INDEX kept_tips_peeled ON kept_tips (peeled) WHERE peeled IS NOT NULL;
