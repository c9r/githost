-- Registry v8 (V2-3, program agents-tree.md "Retiring hands back"): when an agent was retired
-- (POST /api/v3/users/:agent/retire), mirrored to DB_ACCOUNTS (accounts 0007). A retired agent
-- keeps its row and its login, which is never freed. No row is re-queued: every row's value is
-- NULL, which is D1's too.
ALTER TABLE accounts ADD COLUMN retired_at INTEGER;
