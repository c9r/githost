-- The refs aspect, version 16: refs by the commit they're at, and an annotated tag's by its target, so
-- whether a ref write's new tips are roots a clone reaches already (readable-ops visibleAmong) is one
-- probe per tip, never a read of every ref.
CREATE INDEX refs_oid ON refs (oid);
CREATE INDEX refs_peeled ON refs (peeled) WHERE peeled IS NOT NULL;
