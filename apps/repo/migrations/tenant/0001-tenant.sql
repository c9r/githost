-- The Tenant Domain's entity row: one per object, written by its construction (POST /). The
-- object is named t<tenant_id>. epoch counts changes to the rule's inputs (membership, base role,
-- teams, grants, visibility): a cached page signed under an older epoch misses.
CREATE TABLE tenant (
  tenant_id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('User', 'Organization')),
  epoch INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
