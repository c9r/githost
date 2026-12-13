-- DB_ACCOUNTS v9: every directory read by an index (issue agents-list-scans-accounts). The agents
-- view gains `name_lc` (the accounts table's unique login_lc), so principals are found and paged
-- by index rather than by lower(name) over every account; site administrators, whom every
-- principals page lists, have their own small index; repositories are found by lowercased handle
-- and owner.
DROP VIEW IF EXISTS agents;
CREATE VIEW IF NOT EXISTS agents AS SELECT login AS name, login_lc AS name_lc, CASE type WHEN 'Bot' THEN 'agent' ELSE 'human' END AS kind, site_admin AS admin, revoked, created_at FROM accounts WHERE type != 'Organization';
CREATE INDEX IF NOT EXISTS accounts_admins ON accounts(login_lc) WHERE site_admin = 1;
CREATE INDEX IF NOT EXISTS repos_handle_lc ON repos(lower(handle));
CREATE INDEX IF NOT EXISTS repos_owner_lc ON repos(lower(owner));
