-- Record aspect v16: when each agent or person last updated a ref here, for the board's
-- `assignees_active` (src/repo/record.ts activeOf; docs/api/record.md "Board"). ref_log is never
-- pruned, so this index keeps each lookup a seek to the login's newest row.
CREATE INDEX IF NOT EXISTS ref_log_agent_at ON ref_log (lower(agent), at);
