-- A Project's workflows (GitHub's ProjectV2Workflow): its built-in automations, one row per kind a
-- person has changed. A kind with no row runs as GitHub's default (projects.ts WORKFLOWS): "Item
-- closed" and "Pull request merged" on, setting Status to Done; the rest off. `option_id` is the
-- Status option it sets, by id, so a rename keeps it; null for the default's, by name.
CREATE TABLE workflows (
  kind TEXT PRIMARY KEY CHECK (kind IN ('item_added', 'item_reopened', 'item_closed', 'pull_request_merged')),
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  option_id TEXT,
  updated_at INTEGER NOT NULL
);
