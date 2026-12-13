-- The Registry's account_reach (registry v9): how many repositories each account reaches, by its
-- home tenant's count. A site administrator's GET /api/agents reads it beside the page.
CREATE TABLE IF NOT EXISTS account_reach (
  id INTEGER PRIMARY KEY,
  repos INTEGER NOT NULL
);
