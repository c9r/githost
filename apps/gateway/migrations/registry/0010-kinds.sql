-- Registry v10 (users-and-agents): a person's kind is "user", no longer "human", in the Registry's
-- own copy of the agents view (the baseline's, with that one word changed). Reads use DB_ACCOUNTS.
DROP VIEW IF EXISTS agents;
CREATE VIEW IF NOT EXISTS agents AS SELECT login AS name, CASE type WHEN 'Bot' THEN 'agent' ELSE 'user' END AS kind, site_admin AS admin, revoked, created_at FROM accounts WHERE type != 'Organization';
