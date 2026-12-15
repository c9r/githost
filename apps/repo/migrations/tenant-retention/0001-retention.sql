-- The Tenant's retention aspect (design/tenant.md, `retention/prune`): when the next prune is due.
-- Set when something prunable is written and nothing is due; cleared first by the prune, which sets
-- it again while anything prunable remains.
CREATE TABLE retention_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  prune_due_at INTEGER
);
