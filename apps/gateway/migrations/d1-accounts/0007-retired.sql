-- The Registry's accounts.retired_at (registry v8; V2-3, program agents-tree.md "Retiring hands
-- back"): when an agent was retired, or NULL. The notify consumer resolves a mention of a retired
-- agent to its nearest active ancestor from it, in the batch it already makes (events/notify.ts).
ALTER TABLE accounts ADD COLUMN retired_at INTEGER;
