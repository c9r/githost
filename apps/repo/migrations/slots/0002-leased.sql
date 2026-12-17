-- What an open lease's delivery said of the subject (facet → [value, version, tag], as now_facets
-- held it when it was taken): an agent's acknowledgment moves seen_facets to exactly this.
ALTER TABLE slots ADD COLUMN leased_facets TEXT;
