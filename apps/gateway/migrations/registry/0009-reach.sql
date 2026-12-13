-- Registry aspect "registry" v9: how many repositories each account reaches, mirrored to
-- DB_ACCOUNTS (migrations/d1-accounts/0008-reach.sql), so a site administrator's GET /api/agents
-- says it for every principal at a fixed cost. The account's home tenant counts it, as
-- GET /user/agents' repos_count does, and sends changes on its alarm (Tenant.sendReach). A table
-- of its own, not a column on accounts: absent until the home has counted, and safe to make again.
CREATE TABLE IF NOT EXISTS account_reach (
  id INTEGER PRIMARY KEY,
  repos INTEGER NOT NULL
);
