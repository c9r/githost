-- Who replaced a kept tip (repo.ts archivedBy): the update whose old it was. An index only, so an
-- older release rolled back to has no state to understand. IF NOT EXISTS: objects made while the
-- index sat in core's baseline already have it.
CREATE INDEX IF NOT EXISTS ref_log_old ON ref_log(old);
