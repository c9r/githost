-- Tenant v3: fed repositories by name, case-folded, for LIVE_NAME's check on view_repos (repoPage over thousands of fed repositories stays index-backed).
CREATE INDEX IF NOT EXISTS view_repos_lc ON view_repos(lower(repo));
