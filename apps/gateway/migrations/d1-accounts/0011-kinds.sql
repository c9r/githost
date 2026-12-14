-- DB_ACCOUNTS v11 (users-and-agents): a person's kind is "user", no longer "human". The agents view
-- is v9's with that one word changed.
DROP VIEW IF EXISTS agents;
CREATE VIEW IF NOT EXISTS agents AS SELECT login AS name, login_lc AS name_lc, CASE type WHEN 'Bot' THEN 'agent' ELSE 'user' END AS kind, site_admin AS admin, revoked, created_at FROM accounts WHERE type != 'Organization';
